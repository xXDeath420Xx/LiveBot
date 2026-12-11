'use strict';
/*
 * J1 (0.2.31): the stream matcher's worker thread (started by stream-matcher.js). It matches a long stretch of speech
 * against the voice commands with voice-match matchFull (all of it, not only its start and end), off Electron's main
 * thread. Plain CommonJS with no native or Electron module, so it loads from inside app.asar.
 *
 * Messages in:
 *   { type: 'commands', version, commands: [{ text, aliases, negatives }] }   the list the next matches use
 *   { type: 'match', id, version, text }                                       match text against that list
 * Messages out:
 *   { type: 'result', id, version, best, second }   best / second: { i (index in the list), score, how, via, alias,
 *                                                   phraseScore, negScore, penalty } or null
 *   { type: 'stale', id, version }                  the match asked for a list this worker does not have
 *   { type: 'error', id, error }
 * Only text from this PC's own speech recogniser comes in; nothing is written down or sent anywhere.
 */
const { parentPort } = require('node:worker_threads');
const { matchFull } = require('./voice-match');

let version = null;
let commands = [];

function pack(r) {
    if (!r) return null;
    const i = commands.indexOf(r.cmd);
    if (i < 0) return null;
    const { cmd, ...rest } = r;
    return { i, ...rest };
}

parentPort.on('message', (m) => {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'commands') {
        version = m.version;
        commands = Array.isArray(m.commands) ? m.commands : [];
        return;
    }
    if (m.type !== 'match') return;
    if (m.version !== version) { parentPort.postMessage({ type: 'stale', id: m.id, version }); return; }
    try {
        const r = matchFull(m.text, commands);
        parentPort.postMessage({ type: 'result', id: m.id, version, best: pack(r?.best), second: pack(r?.second) });
    } catch (e) {
        parentPort.postMessage({ type: 'error', id: m.id, error: String(e?.message || e) });
    }
});
