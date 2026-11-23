'use strict';
/*
 * Mouse buttons as triggers (Studio 0.2.15, W3.2), through the shared uiohook (uio.js). Off until a mouse trigger exists and
 * mouse triggers are turned on. Only the button and the Ctrl / Alt / Shift / Win keys held are looked at; the pointer
 * position is never read or kept.
 *
 *   MOUSE_BUTTONS        left right middle back forward   (uiohook buttons 1 2 3 4 5)
 *   validMouseMatch(m)   → { ok, value: { button, mods: ['ctrl'|'alt'|'shift'|'win'] }, error }
 *                        Left and right need a modifier, so ordinary clicking never runs anything.
 *   createMouse({ uio, getSettings, onClick, logger })
 *     configure()   follows settings.mouse = { enabled }
 *     status()      { enabled, error }   enabled: listening now
 *     close()
 *   onClick({ button, mods, at })
 */
const MOUSE_BUTTONS = Object.freeze(['left', 'right', 'middle', 'back', 'forward']);
const BY_CODE = { 1: 'left', 2: 'right', 3: 'middle', 4: 'back', 5: 'forward' };
const MODS = ['ctrl', 'alt', 'shift', 'win'];

function validMouseMatch(m = {}) {
    const button = String(m.button || '');
    if (!MOUSE_BUTTONS.includes(button)) return { ok: false, error: 'Pick a mouse button.' };
    const mods = MODS.filter((x) => Array.isArray(m.mods) && m.mods.includes(x));
    if ((button === 'left' || button === 'right') && !mods.length) return { ok: false, error: 'Left and right clicks need Ctrl, Alt, Shift or Win held, so normal clicking does not run anything.' };
    return { ok: true, value: { button, mods } };
}

function createMouse({ uio, getSettings = () => ({ enabled: false }), onClick = () => {}, logger = null, now = () => Date.now() } = {}) {
    let on = false;
    let error = null;
    let mod = null;
    const handler = (e) => {
        const button = BY_CODE[e?.button];
        if (!button) return;
        const mods = [e.ctrlKey && 'ctrl', e.altKey && 'alt', e.shiftKey && 'shift', e.metaKey && 'win'].filter(Boolean);
        try { onClick({ button, mods, at: now() }); } catch (err) { try { logger?.warn?.('[mouse] trigger failed', { error: err.message }); } catch { /* ignore */ } }
    };
    const api = {
        configure() {
            const want = !!(getSettings() || {}).enabled;
            if (want && !on) {
                try { mod = uio.acquire('mouse'); mod.uIOhook.on('mousedown', handler); on = true; error = null; } catch (e) { error = e.message; }
            } else if (!want && on) {
                try { mod.uIOhook.off('mousedown', handler); } catch { /* ignore */ }
                uio.release('mouse');
                on = false;
            }
            return api.status();
        },
        status: () => ({ enabled: on, error }),
        close() {
            if (!on) return;
            try { mod.uIOhook.off('mousedown', handler); } catch { /* ignore */ }
            uio.release('mouse');
            on = false;
        },
    };
    return api;
}

module.exports = { MOUSE_BUTTONS, validMouseMatch, createMouse };
