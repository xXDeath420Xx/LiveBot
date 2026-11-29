'use strict';
/*
 * Studio 0.2.23 (Wave F, gap #69): what the Stream Deck and Loupedeck plugins may ask CertiFried to do with the text to
 * speech queue and the overlays, through Studio's local bridge (bridge-server.js). Studio checks the request and passes it
 * on as the engine request 'remote.control'; the server does the rest and answers with the new state.
 *
 *   REMOTE_TTS_ACTIONS       pause resume skip mute unmute clear replay volume
 *   REMOTE_OVERLAY_ACTIONS   hide show toggle reload
 *   cleanRemote(p) → { what, action, overlay?, value? }   throws bad_params
 *   remoteHandlers({ engineCall }) → { 'remote.control', 'overlays.names' }   bridge methods
 *     overlays.names gives the plugins each overlay's id and name only, never its address or key.
 */
const REMOTE_TTS_ACTIONS = Object.freeze(['pause', 'resume', 'skip', 'mute', 'unmute', 'clear', 'replay', 'volume']);
const REMOTE_OVERLAY_ACTIONS = Object.freeze(['hide', 'show', 'toggle', 'reload']);
const bad = (message) => Object.assign(new Error(message), { code: 'bad_params' });

function cleanRemote(p = {}) {
    const what = p.what === 'overlay' ? 'overlay' : p.what === 'tts' ? 'tts' : null;
    if (!what) throw bad('what is tts or overlay');
    const actions = what === 'tts' ? REMOTE_TTS_ACTIONS : REMOTE_OVERLAY_ACTIONS;
    if (!actions.includes(p.action)) throw bad('unknown action');
    const out = { what, action: p.action };
    if (what === 'overlay') {
        const id = Number(p.overlay);
        if (!Number.isInteger(id) || id < 1) throw bad('overlay is an overlay id');
        out.overlay = id;
    }
    if (p.action === 'volume') {
        const v = Number(p.value);
        if (p.value === '' || p.value == null || !Number.isFinite(v) || v < 0 || v > 100) throw bad('value is 0 to 100');
        out.value = Math.round(v);
    }
    return out;
}

function remoteHandlers({ engineCall }) {
    return {
        'remote.control': async (p) => {
            const r = await engineCall('remote.control', cleanRemote(p || {}));
            return { state: r?.state ?? null };
        },
        'overlays.names': async () => {
            const r = await engineCall('overlays.list', {});
            return { overlays: (Array.isArray(r?.overlays) ? r.overlays : []).slice(0, 100)
                .map((o) => ({ id: Number(o.id), name: String(o.name || o.title || o.sourceName || `Overlay ${o.id}`).slice(0, 80) }))
                .filter((o) => Number.isInteger(o.id) && o.id > 0) };
        },
    };
}

module.exports = { REMOTE_TTS_ACTIONS, REMOTE_OVERLAY_ACTIONS, cleanRemote, remoteHandlers };
