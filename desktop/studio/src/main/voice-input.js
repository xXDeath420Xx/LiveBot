'use strict';
/*
 * Which microphone voice commands fall back to (main.js resolveVoiceInput) when none is saved and Windows names no
 * communications microphone among the devices.
 *
 *   fallbackMic(real, { isBus, app = false }) -> device | null
 *     real    the input devices without 'default' and 'communications' ({id, groupId, label, group?}), in the order they
 *             came
 *     isBus   main.js's test for a Voicemeeter bus, Stereo Mix, a virtual cable, ... (never picked on its own, 0.2.12)
 *     app     the CertiFried Studio app (host.js isApp): the devices are the bridge's mic.sources, OBS's audio sources,
 *             each with its group: 'mic' (the Mic/Aux channel, other audio input captures), 'other' (media, browser,
 *             capture cards, ...) or 'desktop' (desktop and application audio), microphones first. Only a 'mic' source
 *             that is not a bus is ever picked (R25, fix round 1): a source's name says little ("Mikrofon/AUX" has no
 *             "mic"; "Mic check sfx" is a media source), and desktop audio is never "the microphone". None: null (main.js
 *             then uses 'communications', which the bridge reads as OBS's Mic/Aux, and warns when that is a bus).
 *             Electron: a device whose label says "mic", else the first that is not a bus.
 *
 *   appDefaultMic(real) -> device | null   the app only: what the bridge listens to for 'communications' (and '' and
 *             'default'): OBS's Mic/Aux source, else the first audio input capture, i.e. the first 'mic' entry
 *             (mic-rules.cpp pickDefaultMic). main.js shows its name, so a bus there is warned about.
 */
const isMicSource = (d) => !!d && d.group === 'mic';

function fallbackMic(real, { isBus, app = false }) {
    const list = Array.isArray(real) ? real : [];
    if (app) return list.find((d) => isMicSource(d) && !isBus(d)) || null;
    return list.find((d) => !isBus(d) && /mic/i.test(d.label)) || list.find((d) => !isBus(d)) || null;
}

function appDefaultMic(real) {
    return (Array.isArray(real) ? real : []).find(isMicSource) || null;
}

module.exports = { fallbackMic, appDefaultMic };
