/*
 * Remote overlay controls (Wave F, gap #69): hide, show and reload any overlay page open in OBS, from Studio Web, an
 * automation step, CertiFried Studio or its Stream Deck plugin. Text to speech controls (skip, pause, mute, volume, clear,
 * replay) go through the TTS queue (index.js); this file holds the overlay half and the Studio request parser.
 *
 *   createOverlayRemote({ log })
 *     plugin               for overlays/service.js use(): remembers the service handle (bind) and hides a page that opens
 *                          while its overlay is hidden (onAttach)
 *     control(overlay, action) → { ok, hidden, pages }   action: hide | show | toggle | reload. The overlay row must already
 *                          be checked to belong to the profile (the callers do that).
 *     isHidden(overlayId) → boolean
 *   Pages get the SSE frame 'remote' { hidden } or { reload: true } (dashboard/public/js/stream-bot-overlay.js). A hidden page
 *   stays connected and keeps its state; showing it again is instant. Hidden is remembered in memory until shown again or
 *   until the bot restarts.
 *
 *   parseRemote(params) → { ok, what, action, overlay, value } | { ok: false, error }   Studio's 'remote.control' request
 *       { what: 'tts' | 'overlay', action, overlay (overlay id), value (0-100 for volume) }
 * Tested in tests/wave-f-tts.test.js.
 */
export const TTS_ACTIONS = Object.freeze(['pause', 'resume', 'skip', 'mute', 'unmute', 'clear', 'replay', 'volume']);
export const TTS_ACTION_LABEL = Object.freeze({ pause: 'Pause', resume: 'Resume', skip: 'Skip the message being read', mute: 'Mute', unmute: 'Unmute', clear: 'Clear the queue', replay: 'Read the last message again', volume: 'Set the volume' });
export const OVERLAY_ACTIONS = Object.freeze(['hide', 'show', 'toggle', 'reload']);
export const OVERLAY_ACTION_LABEL = Object.freeze({ hide: 'Hide', show: 'Show', toggle: 'Hide or show (switch)', reload: 'Reload the page' });

export function parseRemote(params = {}) {
    const p = params && typeof params === 'object' ? params : {};
    const what = p.what === 'overlay' ? 'overlay' : p.what === 'tts' ? 'tts' : null;
    if (!what) return { ok: false, error: 'bad_params' };
    const action = String(p.action || '');
    if (what === 'tts') {
        if (!TTS_ACTIONS.includes(action)) return { ok: false, error: 'bad_params' };
        let value = null;
        if (action === 'volume') {
            value = Math.round(Number(p.value));
            if (!Number.isFinite(value) || value < 0 || value > 100) return { ok: false, error: 'bad_params' };
        }
        return { ok: true, what, action, overlay: null, value };
    }
    if (!OVERLAY_ACTIONS.includes(action)) return { ok: false, error: 'bad_params' };
    const overlay = /^\d{1,15}$/.test(String(p.overlay ?? '')) ? Number(p.overlay) : null;
    if (!overlay) return { ok: false, error: 'bad_params' };
    return { ok: true, what, action, overlay, value: null };
}

export function createOverlayRemote({ log = () => {} } = {}) {
    const hidden = new Set();
    let svc = null;
    const plugin = {
        bind(s) { svc = s; },
        onAttach(entry, client, { preview } = {}) {
            if (!preview && hidden.has(Number(entry?.overlay?.id))) { try { client.send('remote', { hidden: true }); } catch { /* closed */ } }
        },
    };
    function control(overlay, action) {
        const id = Number(overlay?.id);
        if (!id || !OVERLAY_ACTIONS.includes(action)) return { ok: false, error: 'bad_params' };
        let a = action;
        if (a === 'toggle') a = hidden.has(id) ? 'show' : 'hide';
        if (a === 'hide') hidden.add(id);
        if (a === 'show') hidden.delete(id);
        let pages = 0;
        try {
            const e = svc?.entry?.(id);
            if (e) pages = svc.sendAll(e, 'remote', a === 'reload' ? { reload: true } : { hidden: a === 'hide' });
        } catch (err) { log('warn', 'remote frame failed', { error: err?.message }); }
        return { ok: true, action: a, hidden: hidden.has(id), pages };
    }
    return { plugin, control, isHidden: (id) => hidden.has(Number(id)), get bound() { return !!svc; } };
}

export default { createOverlayRemote, parseRemote, TTS_ACTIONS, OVERLAY_ACTIONS, TTS_ACTION_LABEL, OVERLAY_ACTION_LABEL };
