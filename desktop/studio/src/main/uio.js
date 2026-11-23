'use strict';
/*
 * One shared uiohook-napi hook (Studio 0.2.15). Push to talk and the mouse-button triggers both listen to it, so neither may
 * stop it while the other still needs it.
 *
 *   createUio({ load })
 *     acquire(name) → the uiohook-napi module ({ uIOhook, UiohookKey }); starts the hook on the first user. Throws if the
 *                     native module is missing.
 *     release(name)   stops the hook when the last user is gone
 *     users()         names, for tests
 */
function createUio({ load = () => require('uiohook-napi') } = {}) {
    let mod = null;
    const using = new Set();
    return {
        acquire(name) {
            if (!mod) mod = load();
            if (!using.size) mod.uIOhook.start();
            using.add(name);
            return mod;
        },
        release(name) {
            if (!using.delete(name) || using.size || !mod) return;
            try { mod.uIOhook.stop(); } catch { /* already stopped */ }
        },
        users: () => [...using],
    };
}

module.exports = { createUio };
