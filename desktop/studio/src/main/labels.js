'use strict';
/* Plain names for actions, events and statuses, shared by the Activity log and the tray. */

const ACTION_LABELS = Object.freeze({
    'obs.scene': 'Switch scene', 'obs.preview': 'Set preview scene', 'obs.transition': 'Transition to program',
    'obs.source': 'Show or hide source', 'obs.mute': 'Mute or unmute', 'obs.volume': 'Set volume', 'obs.filter': 'Turn filter on or off',
    'obs.stream': 'Streaming', 'obs.record': 'Recording', 'obs.replay': 'Replay buffer', 'obs.virtualcam': 'Virtual camera',
    'obs.screenshot': 'Screenshot', 'obs.text': 'Set text', 'obs.browser_url': 'Set browser source URL', 'obs.browser_refresh': 'Refresh browser source',
    'obs.hotkey': 'OBS hotkey', 'sound.play': 'Play sound', 'sound.stop': 'Stop all sounds', 'studio.hotkey': 'Press keys', 'light.set': 'Set a light',
    'light.color': 'Set a light colour', 'light.white': 'Set a light to white', 'light.brightness': 'Light brightness', 'light.power': 'Light on or off',
    'light.scene': 'Light scene', 'light.flash': 'Flash a light', 'light.preset': 'Light preset', 'voicemeeter.mute': 'Voicemeeter mute',
    'voicemeeter.gain': 'Voicemeeter gain', 'voicemeeter.profile': 'Voicemeeter settings file', 'voicemeeter.macro': 'Voicemeeter macro button',
    'voice.enable': 'Turn on voice commands', 'voice.set': 'Change voice command settings', 'obs.alert_audio': 'Manage Sound Alerts and Blerp audio', 'system.run': 'Run a program', 'music.prepare': 'Check VOD-safe music', 'devices.check': 'Look for lights and Voicemeeter',
    // 0.2.15
    'obs.media': 'Play or pause media', 'obs.media_file': 'Change a media or image file', 'obs.transform': 'Move or turn a source', 'obs.random_source': 'Show a random source',
    'obs.color': 'Set a colour source', 'obs.record_chapter': 'Add a recording chapter', 'obs.raw': 'Raw OBS request', 'midi.send': 'Send MIDI',
    'file.write': 'Write to a file', 'file.read_line': 'Read a line from a file', 'vts.hotkey': 'VTube Studio hotkey', 'vts.model': 'VTube Studio model',
    'vts.expression': 'VTube Studio expression', 'vts.move': 'Move the VTube Studio model', 'voicemod.voice': 'Voicemod voice', 'voicemod.toggle': 'Voicemod switch',
    'voicemod.sound': 'Voicemod sound', 'voicemod.stop_sounds': 'Stop Voicemod sounds', 'voicemod.beep': 'Voicemod beep', 'wavelink.channel': 'Wave Link channel',
    'wavelink.mix': 'Wave Link mix', 'lumia.command': 'Lumia command', 'lumia.color': 'Lumia colour', 'lumia.default': 'Lumia back to default', 'lumia.tts': 'Lumia text to speech',
    'tits.throw': 'T.I.T.S. throw', 'tits.trigger': 'T.I.T.S. trigger', 'obsbot.preset': 'OBSBOT preset', 'obsbot.zoom': 'OBSBOT zoom', 'obsbot.tracking': 'OBSBOT tracking',
    'obsbot.gimbal': 'OBSBOT gimbal', 'obsbot.power': 'OBSBOT sleep or wake',
});

const EVENT_LABELS = Object.freeze({
    'obs.scene_changed': 'Scene changed', 'obs.stream_started': 'Stream started', 'obs.stream_stopped': 'Stream stopped',
    'obs.recording_started': 'Recording started', 'obs.recording_stopped': 'Recording stopped', 'obs.recording_paused': 'Recording paused',
    'obs.recording_resumed': 'Recording resumed', 'obs.replay_saved': 'Replay saved', 'obs.virtualcam_started': 'Virtual camera on',
    'obs.virtualcam_stopped': 'Virtual camera off',
});

const ENGINE_STATUS = Object.freeze({
    idle: 'Not connected', connecting: 'Connecting', connected: 'Connected', reconnecting: 'Reconnecting',
    auth_failed: 'Not paired', revoked: 'Removed on the dashboard', replaced: 'Connected from another copy of the app', stopped: 'Not connected',
});

const OBS_STATUS = Object.freeze({
    off: 'Off', connecting: 'Connecting', connected: 'Connected', unreachable: 'Not reachable',
    auth_failed: 'Wrong password', too_old: 'OBS WebSocket is too old (needs version 5)',
});

/** One short line describing the main parameter of an action. */
function summarise(action, p = {}) {
    const pick = (...keys) => keys.map((k) => p[k]).filter((v) => v != null && v !== '').join(' · ');
    switch (action) {
        case 'obs.scene': case 'obs.preview': return pick('scene');
        case 'obs.source': return pick('source', 'visible');
        case 'obs.mute': return pick('input', 'state');
        case 'obs.volume': return p.input ? `${p.input} · ${p.volume}%` : '';
        case 'obs.filter': return pick('source', 'filter', 'state');
        case 'obs.stream': case 'obs.record': case 'obs.replay': case 'obs.virtualcam': return pick('state');
        case 'obs.text': return pick('source');
        case 'obs.browser_url': case 'obs.browser_refresh': case 'obs.screenshot': return pick('source');
        case 'obs.hotkey': return pick('name');
        case 'sound.play': return pick('sound');
        case 'studio.hotkey': return pick('keys');
        case 'light.set': case 'light.color': case 'light.flash': return [p.device || 'all lights', p.color].filter(Boolean).join(' · ');
        case 'light.white': return `${p.device || 'all lights'} · ${p.kelvin} K`;
        case 'light.brightness': return `${p.device || 'all lights'} · ${p.brightness}%`;
        case 'light.power': return `${p.device || 'all lights'} · ${p.state}`;
        case 'light.scene': return pick('device', 'scene');
        case 'light.preset': return pick('preset');
        case 'voicemeeter.mute': return pick('target', 'state');
        case 'voicemeeter.gain': return `${p.target} · ${p.mode === 'adjust' ? (p.gain > 0 ? '+' : '') : ''}${p.gain} dB`;
        case 'voicemeeter.profile': return pick('profile');
        case 'system.run': return pick('program');
        case 'voicemeeter.macro': return `button ${p.button} · ${p.state}`;
        case 'obs.media': return pick('source', 'state');
        case 'obs.media_file': return pick('source', 'file');
        case 'obs.transform': case 'obs.color': return pick('source', 'color');
        case 'obs.random_source': return pick('scene');
        case 'obs.record_chapter': return pick('name');
        case 'obs.raw': return pick('request');
        case 'midi.send': return pick('device', 'kind', 'number');
        case 'file.write': case 'file.read_line': return [p.folder, p.file].filter(Boolean).join('\\');
        case 'vts.hotkey': return pick('hotkey');
        case 'vts.model': return pick('model');
        case 'vts.expression': return pick('expression', 'state');
        case 'voicemod.voice': return pick('voice');
        case 'voicemod.toggle': return pick('what', 'state');
        case 'voicemod.sound': return pick('sound');
        case 'wavelink.channel': return pick('channel', 'mix', 'state', 'level');
        case 'wavelink.mix': return pick('mix', 'state', 'level');
        case 'lumia.command': return pick('command');
        case 'lumia.color': return pick('color');
        case 'tits.throw': return pick('item', 'count');
        case 'tits.trigger': return pick('trigger');
        case 'obsbot.preset': return pick('preset');
        case 'obsbot.zoom': return pick('zoom');
        case 'obsbot.tracking': return pick('mode');
        case 'obsbot.gimbal': return pick('action');
        default: return '';
    }
}

module.exports = { ACTION_LABELS, EVENT_LABELS, ENGINE_STATUS, OBS_STATUS, summarise };
