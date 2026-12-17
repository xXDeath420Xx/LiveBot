'use strict';
/*
 * Studio 0.2.31: PC voice commands in plain words, for Studio's own "Recent activity" (and the Voice tab's list of what
 * can be said). Built from the action id and the result code only: never a window title, a file name or what was heard.
 *
 *   PC_LABELS            { [action id from pc-commands.json]: 'minimise a window', ... }
 *   pcLabel(id)          the label, or 'a PC command'
 *   pcActivity(entry)    a voice log line → one activity line, or null when the line is not a finished PC action:
 *                          pc-done     { kind: 'action', title: 'Voice: <label>', detail: 'done', ok: true }
 *                          pc-refused  { ..., detail: 'refused: <code>', ok: false }   (the list tags it failed)
 *                          pc-confirm  { ..., detail: 'waiting for confirm', ok: true }
 *                        <code> is shown only when it is a plain code word (busy, not_allowed, ambiguous ...)
 */
const PC_LABELS = Object.freeze({
    'app.open': 'open an app',
    'app.close': 'close an app',
    'app.focus': 'switch to an app',
    'window.focus': 'switch to a window',
    'window.minimise': 'minimise a window',
    'window.maximise': 'maximise a window',
    'window.restore': 'restore a window',
    'window.snap': 'snap a window to a side',
    'window.half': 'make a window half size',
    'window.full': 'make a window full size',
    'window.monitor': 'move a window to another screen',
    'window.showDesktop': 'show the desktop',
    'window.close': 'close a window',
    'volume.masterSet': 'set the volume',
    'volume.masterUp': 'turn the volume up',
    'volume.masterDown': 'turn the volume down',
    'volume.masterMute': 'mute the sound',
    'volume.masterUnmute': 'unmute the sound',
    'volume.appSet': "set an app's volume",
    'volume.appUp': 'turn an app up',
    'volume.appDown': 'turn an app down',
    'volume.appMute': 'mute an app',
    'volume.appUnmute': 'unmute an app',
    'mic.mute': 'mute the microphone',
    'mic.unmute': 'unmute the microphone',
    'media.playPause': 'play or pause',
    'media.next': 'next song',
    'media.previous': 'previous song',
    'folder.open': 'open a folder',
    'file.openIn': 'open a file in an app',
    'file.move': 'move files',
    'file.copy': 'copy files',
    'pc.undo': 'undo the last move',
    'pc.help': 'show what you can say',
    'studio.show': 'show CertiFried Studio',
    'web.go': 'go to a website',
    'web.goOn': 'go to a channel or profile',
    'web.search': 'search Google',
    'web.wrong': 'say the site was wrong',
    'tab.new': 'open a tab',
    'tab.close': 'close a tab',
    'tab.reopen': 'reopen a tab',
    'tab.refresh': 'refresh the page',
    'tab.next': 'next tab',
    'tab.previous': 'previous tab',
    'web.back': 'go back a page',
    'web.forward': 'go forward a page',
});

const CODE = /^[a-z][a-z_-]{0,29}$/;

function pcLabel(id) {
    return typeof id === 'string' && Object.prototype.hasOwnProperty.call(PC_LABELS, id) ? PC_LABELS[id] : 'a PC command';
}

function pcActivity(e) {
    const outcome = e?.outcome;
    if (outcome !== 'pc-done' && outcome !== 'pc-refused' && outcome !== 'pc-confirm') return null;
    const title = `Voice: ${pcLabel(e.action)}`;
    if (outcome === 'pc-done') return { kind: 'action', title, detail: 'done', ok: true };
    if (outcome === 'pc-confirm') return { kind: 'action', title, detail: 'waiting for confirm', ok: true };
    const code = typeof e.result === 'string' && CODE.test(e.result) ? e.result : null;
    const detail = code ? `refused: ${code}` : 'refused';
    return { kind: 'action', title, detail, ok: false };
}

module.exports = { PC_LABELS, pcLabel, pcActivity };
