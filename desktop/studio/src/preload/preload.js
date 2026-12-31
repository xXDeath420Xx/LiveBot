'use strict';
/* The main window's bridge: a fixed list of calls into the main process, and three pushed updates. */
const { contextBridge, ipcRenderer } = require('electron');

const CALLS = new Set([
    'state:get', 'pair', 'unpair', 'link:start', 'link:open', 'link:cancel', 'obs:import', 'app:copy', 'setup:status', 'docks:prepare', 'docks:add', 'theme:install', 'scenes:create', 'scenes:pick', 'overlays:list', 'overlays:add', 'voice:settings', 'voice:devices', 'voice:refresh', 'voice:useMic', 'voice:retryWhisper', 'voice:train', 'voice:learn', 'voice:pc-set', 'voice:pc-pick-folder', 'voice:pc-help', 'voice:pc-browsers', 'voice:pc-ai-models', 'vod:check', 'vod:keepOut', 'vod:record', 'vod:kick', 'server:set', 'engine:reconnect', 'obs:save', 'obs:reconnect',
    'sound:settings', 'sound:devices', 'sound:test', 'sound:stop', 'sound:openFolder', 'sound:sync',
    'hotkeys:save', 'hotkeys:pause', 'hotkeys:run', 'automations:refresh',
    'vod:removeSource', 'lights:find', 'lights:off', 'lights:drivers', 'lights:add', 'lights:pair', 'lights:forget', 'lights:test', 'lights:cloud', 'lights:cloudTest', 'lights:tuyaAdd', 'lights:tuyaImport', 'voice:clearLog', 'alertAudio:find', 'alertAudio:apply', 'alertAudio:undo', 'programs:pick', 'programs:save', 'programs:remove',
    'heart:scan', 'heart:probe', 'heart:choose', 'heart:forget', 'heart:reconnect', 'heart:settings',
    'midi:settings', 'midi:list', 'gamepad:settings', 'gamepad:list', 'mouse:settings', 'files:pick', 'files:save', 'files:remove', 'triggers:save', 'triggers:run',
    'apps:settings', 'apps:secret', 'apps:check', 'apps:forget', 'obs:raw',
    'games:saveServer', 'games:removeServer', 'games:test', 'games:settings', 'games:showScript',
    'tools:settings', 'tools:saveDevice', 'tools:removeDevice', 'tools:testDevice', 'tools:ollama', 'tools:promptTest', 'tools:installLoupedeck',
    'mcp:settings', 'mcp:tool', 'mcp:token', 'mcp:check',
    'voicemeeter:settings', 'voicemeeter:detect', 'streamdeck:settings', 'streamdeck:token', 'streamdeck:install',
    'app:settings', 'app:checkUpdates', 'app:installUpdate', 'app:openLogs', 'app:openPage', 'app:registerLinks', 'app:quit',
]);
const PUSHES = new Set(['state', 'activity', 'pair-code', 'voice-level', 'voice-log', 'voice-pc-help', 'voice-pc-apps', 'heart', 'input-seen']);

contextBridge.exposeInMainWorld('studio', {
    call: (channel, payload) => (CALLS.has(channel) ? ipcRenderer.invoke(channel, payload) : Promise.resolve({ ok: false, error: 'unknown call' })),
    on: (channel, fn) => {
        if (!PUSHES.has(channel)) return () => {};
        const h = (_e, v) => fn(v);
        ipcRenderer.on(channel, h);
        return () => ipcRenderer.removeListener(channel, h);
    },
});
