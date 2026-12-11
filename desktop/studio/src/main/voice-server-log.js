'use strict';
/*
 * What the voice log sends to CertiFried (0.2.31: moved out of main.js so it can be tested).
 * 0.2.12: 'short' (a burst the voice detector dropped), 'wake' and (0.2.31) 'private' stay on this PC; 'nowake' is ordinary
 * speech to the server.
 * 0.2.31: PC voice commands. A finished PC line (done, refused, asked to confirm, cancelled) goes to the server as plain
 * 'noise' with no words at all (heard, phrase, closest, closestAutomationId, via, alias empty; confidence 0), whatever the
 * speech-log switches say: what a PC command was (a window title, a file name, the transcript) never leaves this PC, and
 * neither does its result or its error text. The lead word alone ('pc-lead') and a held start ('pc-held') stay local.
 */
const SERVER_OUTCOME = { fired: 'fired', below: 'below', cooldown: 'cooldown', noise: 'noise', disabled: 'disabled', nowake: 'noise',
    'pc-done': 'noise', 'pc-refused': 'noise', 'pc-confirm': 'noise', 'pc-cancelled': 'noise' };

/** A line PC control decided (any 'pc-' outcome). */
const isPcOutcome = (outcome) => typeof outcome === 'string' && outcome.startsWith('pc-');

function voiceSummary(e, v) {
    const outcome = SERVER_OUTCOME[e.outcome];
    if (isPcOutcome(e.outcome)) {
        return { id: e.id || null, t: e.t, phrase: null, confidence: 0, threshold: null, outcome, automationId: null,
            heard: null, closest: null, closestAutomationId: null, via: null, alias: null };
    }
    // 0.2.13: the id (so the dashboard can teach from a line), the closest command also for "not a command", and whether an
    // alias matched. The words go only with both "log all speech" and "show the words on the dashboard", for every outcome,
    // so the dashboard can learn from near misses and undo a wrong run.
    return { id: e.id || null, t: e.t, phrase: outcome === 'noise' ? null : (e.phrase || null), confidence: e.confidence ?? 0, threshold: e.threshold ?? null, outcome, automationId: e.automationId || null,
        heard: v.logAllSpeech && v.shareSpeechText ? (e.heard || null) : null,
        closest: e.closest || null, closestAutomationId: e.closestAutomationId || null, via: e.via || null, alias: e.via === 'alias' ? (e.alias || null) : null };
}

module.exports = { SERVER_OUTCOME, voiceSummary, isPcOutcome };
