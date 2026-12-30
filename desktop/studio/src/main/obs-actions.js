'use strict';
/*
 * obs.* actions → obs-websocket v5 requests.
 *
 *   OBS_ACTIONS                     the action types handled here
 *   runObsAction(obs, type, params, { screenshotDir, now, setTimer })
 *       obs = { call(requestType, data) }  (an obs-websocket-js instance, or the wrapper in obs.js)
 *       → result object (sent back in the ack), or throws an Error whose .code is a short reason
 *
 * Reasons: obs_not_connected, bad_params, scene_not_found, source_not_found, input_not_found, filter_not_found,
 * hotkey_not_found, studio_mode_off, not_recording, not_a_text_source, not_a_browser_source, replay_buffer_off,
 * obs_error. Start/stop actions check the current state first, so "start" while already running answers ok with
 * changed: false instead of an error.
 *
 * 0.2.15 (capability 'obsextra'; W2.13 and W3.10):
 *   obs.media         { source, state: play | pause | toggle | restart | stop | next | previous }  TriggerMediaInputAction
 *   obs.media_file    { source, folder, file }  an image or media source shows a file from one of the folders the streamer
 *                     allowed in Studio (ctx.resolveFile); CertiFried never sends a full path
 *   obs.transform     { scene, source, x, y, rotation, scaleX, scaleY, flip: '' | horizontal | vertical | both }  (empty = keep)
 *   obs.random_source { scene, sources: 'a, b, c' (empty: every source in the scene) }  shows one at random, hides the others
 *   obs.color         { source, color: '#rrggbb' }  a Colour Source
 *   obs.record_chapter { name }  a chapter marker in the recording (OBS 30.2+, Hybrid MP4)
 *   obs.raw           { request, data: JSON text }  only when the streamer turned on "Allow raw OBS requests" (ctx.allowRaw()),
 *                     and only the requests in RAW_ALLOWED (scenes, transitions, mute, volume, filters on or off, whether a source
 *                     shows and where, media control, reading status)
 * Reasons added: not_a_media_source, not_a_color_source, raw_off, raw_blocked.
 *
 * obs.browser_url opens no address on this PC or a private network (not_allowed), except the pages of CertiFried's own overlays:
 * ctx.ownPages() → the addresses of the server Studio is connected to and of Studio's local pages (local-overlay.js).
 *
 * 0.2.18 (capability 'obsread'; stream bot wave 4, O18): obs.read { what, scene?, source?, input?, filter? } → { value } as text,
 * which the server puts into {args.<name>} for the automation's next steps. Read-only requests; `what` is one of OBS_READ.
 */
const net = require('node:net');
const path = require('node:path');

const OBS_ACTIONS = Object.freeze([
    'obs.scene', 'obs.preview', 'obs.transition', 'obs.source', 'obs.mute', 'obs.volume', 'obs.filter', 'obs.stream',
    'obs.record', 'obs.replay', 'obs.virtualcam', 'obs.screenshot', 'obs.text', 'obs.browser_url', 'obs.browser_refresh',
    'obs.hotkey',
    'obs.media', 'obs.media_file', 'obs.transform', 'obs.random_source', 'obs.color', 'obs.record_chapter', 'obs.raw',
    'obs.read',
]);
const OBS_READ = Object.freeze(['scene', 'preview_scene', 'streaming', 'recording', 'stream_time', 'record_time', 'source_visible', 'input_muted', 'input_volume',
    'text', 'filter_enabled', 'virtualcam', 'replay_buffer', 'studio_mode']);
const yesNo = (b) => (b ? 'yes' : 'no');
const timecode = (t) => String(t || '').replace(/\.\d+$/, '') || '0:00:00';
const OBS_EXTRA_ACTIONS = Object.freeze(['obs.media', 'obs.media_file', 'obs.transform', 'obs.random_source', 'obs.color', 'obs.record_chapter', 'obs.raw']);

// The raw requests an automation may send. A list of what is allowed, so a request OBS adds later is refused until somebody has looked
// at it. Nothing that takes a settings object or a file path is on it, and nothing that adds, renames or removes things in OBS.
// The website has the same list (core/stream-bot/devices/studio-extras.js).
const RAW_ALLOWED = new Set([
    // reading status
    'GetVersion', 'GetStats', 'GetStreamStatus', 'GetRecordStatus', 'GetVirtualCamStatus', 'GetReplayBufferStatus', 'GetOutputStatus', 'GetStudioModeEnabled', 'GetSourceActive', 'GetInputList', 'GetSpecialInputs',
    // scenes
    'GetSceneList', 'GetGroupList', 'GetCurrentProgramScene', 'SetCurrentProgramScene', 'GetCurrentPreviewScene', 'SetCurrentPreviewScene', 'SetStudioModeEnabled',
    // transitions
    'GetTransitionKindList', 'GetSceneTransitionList', 'GetCurrentSceneTransitionCursor', 'SetCurrentSceneTransition', 'SetCurrentSceneTransitionDuration', 'TriggerStudioModeTransition', 'SetTBarPosition',
    'GetSceneSceneTransitionOverride', 'SetSceneSceneTransitionOverride',
    // mute, volume, filters on or off
    'GetInputMute', 'SetInputMute', 'ToggleInputMute', 'GetInputVolume', 'SetInputVolume', 'SetSourceFilterEnabled',
    // whether a source shows, and where
    'GetSceneItemList', 'GetGroupSceneItemList', 'GetSceneItemId', 'GetSceneItemSource', 'GetSceneItemEnabled', 'SetSceneItemEnabled', 'GetSceneItemTransform', 'SetSceneItemTransform', 'GetSceneItemIndex', 'SetSceneItemIndex',
    // media
    'GetMediaInputStatus', 'SetMediaInputCursor', 'OffsetMediaInputCursor', 'TriggerMediaInputAction',
]);

// This PC and private networks, for obs.browser_url: numbers here, names in LOCAL_NAME (and any name without a dot).
const LOCAL = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]]) LOCAL.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10]]) LOCAL.addSubnet(ip, bits, 'ipv6');
const LOCAL_NAME = /(^|\.)(localhost|local|internal|intranet|lan|corp|home\.arpa)$/i;
/** Is this host on this PC or a private network? URL.hostname has already turned 2130706433 and 0x7f.1 into 127.0.0.1. */
function localHost(hostname) {
    const h = String(hostname || '').replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const v = net.isIP(h);
    if (v) return LOCAL.check(h, v === 6 ? 'ipv6' : 'ipv4');
    return !h.includes('.') || LOCAL_NAME.test(h);
}
function isOwnPage(u, ownPages) {
    try { return (typeof ownPages === 'function' ? ownPages() : []).some((x) => { try { return new URL(x).origin === u.origin; } catch { return false; } }); } catch { return false; }
}

const MEDIA_ACTION = { play: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY', pause: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PAUSE', stop: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_STOP',
    restart: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART', next: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_NEXT', previous: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PREVIOUS' };
const IMAGE_EXT = /\.(png|jpe?g|gif|bmp|webp|tga|psd)$/i;
const MEDIA_EXT = /\.(mp4|mkv|mov|webm|flv|avi|ts|m4v|mp3|wav|ogg|m4a|flac|aac|opus|gif|png|jpe?g|webp)$/i;

// obs-websocket v5 RequestStatus codes used below
const RS = { notFound: 600, outputRunning: 500, outputNotRunning: 501, outputPaused: 502, outputNotPaused: 503, outputDisabled: 504, studioModeActive: 505, studioModeNotActive: 506 };

function fail(code, message) {
    const e = new Error(message || code);
    e.code = code;
    return e;
}

function name(v, field, { optional = false, max = 256 } = {}) {
    const s = v == null ? '' : String(v).trim();
    if (!s) { if (optional) return ''; throw fail('bad_params', `missing ${field}`); }
    if (s.length > max) throw fail('bad_params', `${field} is too long`);
    return s;
}

function pick(v, allowed, dflt) {
    const s = String(v ?? '').toLowerCase();
    return allowed.includes(s) ? s : dflt;
}

/** Call OBS, turning its error codes into our reasons. */
async function call(obs, type, data, notFound = 'not_found') {
    try {
        return (await obs.call(type, data)) || {};
    } catch (e) {
        const code = Number(e?.code);
        if (code === RS.notFound) throw fail(notFound, e.message);
        if (code === RS.studioModeNotActive) throw fail('studio_mode_off', 'Turn on Studio Mode in OBS first');
        if (e?.code === 'obs_not_connected') throw e;
        throw fail('obs_error', String(e?.message || 'OBS refused the request').slice(0, 200));
    }
}

async function currentScene(obs) {
    const r = await call(obs, 'GetCurrentProgramScene');
    return r.sceneName || r.currentProgramSceneName;
}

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

function safeFileName(s) {
    return String(s).replace(/[^A-Za-z0-9 _.-]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 60) || 'source';
}

function stamp(d) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

async function runObsAction(obs, type, params = {}, ctx = {}) {
    if (!obs || !obs.connected) throw fail('obs_not_connected', 'OBS is not connected');
    const p = params || {};
    switch (type) {
        case 'obs.scene': {
            const scene = name(p.scene, 'scene');
            await call(obs, 'SetCurrentProgramScene', { sceneName: scene }, 'scene_not_found');
            return { scene };
        }
        case 'obs.preview': {
            const scene = name(p.scene, 'scene');
            const sm = await call(obs, 'GetStudioModeEnabled');
            if (!sm.studioModeEnabled) throw fail('studio_mode_off', 'Turn on Studio Mode in OBS first');
            await call(obs, 'SetCurrentPreviewScene', { sceneName: scene }, 'scene_not_found');
            return { preview: scene };
        }
        case 'obs.transition': {
            const sm = await call(obs, 'GetStudioModeEnabled');
            if (!sm.studioModeEnabled) throw fail('studio_mode_off', 'Turn on Studio Mode in OBS first');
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
                // Put the person's own transition back once this one has played.
                const wait = (duration ?? restore.duration ?? 300) + 500;
                const later = async () => {
                    try {
                        if (transition && restore.name) await obs.call('SetCurrentSceneTransition', { transitionName: restore.name });
                        if (duration != null && restore.duration) await obs.call('SetCurrentSceneTransitionDuration', { transitionDuration: restore.duration });
                    } catch { /* OBS went away; nothing to restore */ }
                };
                (ctx.setTimer || setTimeout)(later, wait);
            }
            return { transitioned: true, transition: transition || null };
        }
        case 'obs.source': {
            const source = name(p.source, 'source');
            const scene = name(p.scene, 'scene', { optional: true }) || await currentScene(obs);
            const mode = pick(p.visible, ['show', 'hide', 'toggle'], 'toggle');
            const { sceneItemId } = await call(obs, 'GetSceneItemId', { sceneName: scene, sourceName: source }, 'source_not_found');
            let enabled = mode === 'show';
            if (mode === 'toggle') {
                const cur = await call(obs, 'GetSceneItemEnabled', { sceneName: scene, sceneItemId }, 'source_not_found');
                enabled = !cur.sceneItemEnabled;
            }
            await call(obs, 'SetSceneItemEnabled', { sceneName: scene, sceneItemId, sceneItemEnabled: enabled }, 'source_not_found');
            return { scene, source, visible: enabled };
        }
        case 'obs.mute': {
            const input = name(p.input, 'input');
            const mode = pick(p.state, ['mute', 'unmute', 'toggle'], 'toggle');
            if (mode === 'toggle') {
                const r = await call(obs, 'ToggleInputMute', { inputName: input }, 'input_not_found');
                return { input, muted: !!r.inputMuted };
            }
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
            if (mode === 'toggle') {
                const cur = await call(obs, 'GetSourceFilter', { sourceName: source, filterName: filter }, 'filter_not_found');
                enabled = !cur.filterEnabled;
            }
            await call(obs, 'SetSourceFilterEnabled', { sourceName: source, filterName: filter, filterEnabled: enabled }, 'filter_not_found');
            return { source, filter, enabled };
        }
        case 'obs.stream': {
            const r = await setOutput(obs, 'stream', pick(p.state, ['start', 'stop', 'toggle'], 'toggle'));
            return { streaming: r.active, changed: r.changed };
        }
        case 'obs.record': {
            const mode = pick(p.state, ['start', 'stop', 'toggle', 'pause', 'resume', 'toggle_pause'], 'toggle');
            if (['start', 'stop', 'toggle'].includes(mode)) {
                const r = await setOutput(obs, 'record', mode);
                return { recording: r.active, changed: r.changed };
            }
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
                const st = await call(obs, 'GetReplayBufferStatus');
                if (!st.outputActive) throw fail('replay_buffer_off', 'Start the replay buffer in OBS first');
                await call(obs, 'SaveReplayBuffer');
                return { saved: true };
            }
            const r = await setOutput(obs, 'replay', mode);
            return { replayBuffer: r.active, changed: r.changed };
        }
        case 'obs.virtualcam': {
            const r = await setOutput(obs, 'virtualcam', pick(p.state, ['start', 'stop', 'toggle'], 'toggle'));
            return { virtualCam: r.active, changed: r.changed };
        }
        case 'obs.screenshot': {
            if (!ctx.screenshotDir) throw fail('bad_params', 'no screenshot folder');
            const source = name(p.source, 'source', { optional: true }) || await currentScene(obs);
            const file = path.join(ctx.screenshotDir, `${safeFileName(source)} ${stamp(new Date((ctx.now || Date.now)()))}.png`);
            await call(obs, 'SaveSourceScreenshot', { sourceName: source, imageFormat: 'png', imageFilePath: file, imageCompressionQuality: -1 }, 'source_not_found');
            return { source, file: path.basename(file) };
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
            if (localHost(u.hostname) && !isOwnPage(u, ctx.ownPages)) throw fail('not_allowed', 'an automation does not open an address on this PC or your own network');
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
        case 'obs.hotkey': {
            const hotkey = name(p.name ?? p.hotkey, 'name');
            await call(obs, 'TriggerHotkeyByName', { hotkeyName: hotkey }, 'hotkey_not_found');
            return { hotkey };
        }
        case 'obs.media': {
            const source = name(p.source, 'source');
            let state = pick(p.state, ['play', 'pause', 'toggle', 'restart', 'stop', 'next', 'previous'], 'toggle');
            if (state === 'toggle') {
                const st = await call(obs, 'GetMediaInputStatus', { inputName: source }, 'source_not_found');
                state = st.mediaState === 'OBS_MEDIA_STATE_PLAYING' ? 'pause' : 'play';
            }
            await call(obs, 'TriggerMediaInputAction', { inputName: source, mediaAction: MEDIA_ACTION[state] }, 'source_not_found');
            return { source, media: state };
        }
        case 'obs.media_file': {
            const source = name(p.source, 'source');
            if (typeof ctx.resolveFile !== 'function') throw fail('not_allowed', 'Pick folders Studio may use first (Triggers, Folders Studio may use)');
            const file = ctx.resolveFile(p.folder, p.file);
            const cur = await call(obs, 'GetInputSettings', { inputName: source }, 'source_not_found');
            const kind = String(cur.inputKind || '');
            let settings;
            if (kind === 'image_source') { if (!IMAGE_EXT.test(file)) throw fail('bad_params', 'an image source needs an image file'); settings = { file }; }
            else if (kind === 'ffmpeg_source') { if (!MEDIA_EXT.test(file)) throw fail('bad_params', 'a media source needs a video or audio file'); settings = { local_file: file, is_local_file: true }; }
            else if (kind === 'vlc_source') { if (!MEDIA_EXT.test(file)) throw fail('bad_params', 'a VLC source needs a video or audio file'); settings = { playlist: [{ value: file, hidden: false, selected: false }] }; }
            else throw fail('not_a_media_source', `${source} is not an image or media source`);
            await call(obs, 'SetInputSettings', { inputName: source, inputSettings: settings, overlay: true }, 'source_not_found');
            return { source, file: path.win32.basename(file) };
        }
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
            // OBS keeps colours as 0xAABBGGRR
            const color = ((0xff << 24) | (parseInt(m[3], 16) << 16) | (parseInt(m[2], 16) << 8) | parseInt(m[1], 16)) >>> 0;
            await call(obs, 'SetInputSettings', { inputName: source, inputSettings: { color }, overlay: true }, 'source_not_found');
            return { source, color: `#${m[1]}${m[2]}${m[3]}`.toLowerCase() };
        }
        case 'obs.record_chapter': {
            const st = await call(obs, 'GetRecordStatus');
            if (!st.outputActive) throw fail('not_recording', 'OBS is not recording');
            const chapter = String(p.name ?? '').trim().slice(0, 100);
            await call(obs, 'CreateRecordChapter', chapter ? { chapterName: chapter } : {});
            return { chapter: chapter || null };
        }
        case 'obs.raw': {
            if (typeof ctx.allowRaw !== 'function' || !ctx.allowRaw()) throw fail('raw_off', 'Raw OBS requests are off in CertiFried Studio (Settings, OBS)');
            const request = name(p.request, 'request', { max: 80 });
            if (!/^[A-Z][A-Za-z]{2,79}$/.test(request)) throw fail('bad_params', 'request must be an obs-websocket request name, such as GetSceneList');
            if (!RAW_ALLOWED.has(request)) throw fail('raw_blocked', `${request} is not allowed from an automation`);
            let data = {};
            const text = String(p.data ?? '').trim();
            if (text) {
                if (text.length > 20000) throw fail('bad_params', 'data is too long');
                try { data = JSON.parse(text); } catch { throw fail('bad_params', 'data must be JSON, such as {"sceneName":"Live"}'); }
                if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail('bad_params', 'data must be a JSON object');
            }
            const r = await call(obs, request, data);
            const out = JSON.stringify(r);
            return { request, response: out.length > 2000 ? `${out.slice(0, 2000)}...` : out };
        }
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
        default:
            throw fail('unknown_action', `unknown action ${String(type).slice(0, 40)}`);
    }
}

module.exports = { OBS_ACTIONS, OBS_EXTRA_ACTIONS, OBS_READ, RAW_ALLOWED, runObsAction, RS };
