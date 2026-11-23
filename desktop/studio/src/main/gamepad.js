'use strict';
/*
 * Game controller buttons as triggers (Studio 0.2.15, W3.2), through the input helper: Xbox-style controllers with XInput,
 * other pads and joysticks with winmm. Off until turned on; the helper polls only while it is on.
 *
 *   createGamepad({ helper, getSettings, onControl, logger, now })
 *     configure()   follows settings.gamepad = { enabled }
 *     list()        → [{ id, name }]   the controllers plugged in now
 *     recent()      the last 20 presses, so the streamer can see what a button is called
 *     status()      { enabled, error }
 *   onControl({ pad, name, control, down, at }) for every press and release (the helper reports only changes).
 */
function createGamepad({ helper, getSettings = () => ({ enabled: false }), onControl = () => {}, logger = null, now = () => Date.now() } = {}) {
    let enabled = false;
    let error = null;
    const last = [];
    helper.on('pad', (m) => {
        if (!enabled) return;
        const ev = { pad: String(m.pad || '').slice(0, 20), name: String(m.name || '').slice(0, 64), control: String(m.control || '').slice(0, 20), down: !!m.down, at: now() };
        if (!/^(xinput|joy):\d{1,2}$/.test(ev.pad) || !/^[A-Za-z0-9_+-]{1,20}$/.test(ev.control)) return;
        if (ev.down) { last.push(ev); if (last.length > 20) last.shift(); }
        try { onControl(ev); } catch (e) { try { logger?.warn?.('[gamepad] trigger failed', { error: e.message }); } catch { /* ignore */ } }
    });
    helper.on('ready', () => { if (enabled) helper.request('pad.watch', { on: true }).catch((e) => { error = e.code || e.message; }); });
    const api = {
        async configure() {
            const on = !!(getSettings() || {}).enabled;
            if (on && !enabled) {
                enabled = true;
                helper.acquire('gamepad');
                try { await helper.request('pad.watch', { on: true }); error = null; } catch (e) { error = e.code || e.message; }
            } else if (!on && enabled) {
                try { await helper.request('pad.watch', { on: false }, 2000); } catch { /* stopping anyway */ }
                enabled = false;
                helper.release('gamepad');
            }
            return api.status();
        },
        async list() {
            if (!enabled) return [];
            const r = await helper.request('pad.list');
            return (r.pads || []).map((p) => ({ id: p.id, name: p.name }));
        },
        recent: () => last.slice(),
        status: () => ({ enabled, error }),
    };
    return api;
}

module.exports = { createGamepad };
