/*
 * CertiFried for the Logi Plugin Service (Loupedeck CT, Live, Live S, MX Creative Console; Studio 0.2.23, gap #43 and #69).
 * What each button and dial does, independent of Logitech's SDK (index.js wires the SDK to this; the tests drive it
 * directly).
 *
 *   TTS_BUTTONS                  the button actions: name, label, the remote.control action they send
 *   createDeck({ link, log })    → { press(name), turn(ticks), resetVolume(), state }
 *     link = { request(method, params) }   (src/link.js: Studio's local bridge with the key file Studio writes)
 *     press('tts_skip')  → remote.control { what: 'tts', action: 'skip' }
 *     turn(+2)           → remote.control { what: 'tts', action: 'volume', value: volume + 2 × 5 }   (0-100)
 *
 * Logitech's Node.js SDK (0.1.1, alpha) has no per-button settings yet, so every action here is fixed: the text to
 * speech queue's buttons and one volume dial. Overlays and automations need a setting (which one), so they stay on the
 * Stream Deck plugin and on Studio's hotkeys (which a Loupedeck button can press) until the SDK can carry one.
 */
export const TTS_BUTTONS = Object.freeze([
    { name: 'tts_skip', label: 'TTS: skip', description: 'Skips the text to speech message playing now.', action: 'skip' },
    { name: 'tts_pause', label: 'TTS: pause', description: 'Pauses text to speech; messages wait.', action: 'pause' },
    { name: 'tts_resume', label: 'TTS: resume', description: 'Resumes text to speech.', action: 'resume' },
    { name: 'tts_mute', label: 'TTS: mute', description: 'Mutes text to speech.', action: 'mute' },
    { name: 'tts_unmute', label: 'TTS: unmute', description: 'Unmutes text to speech.', action: 'unmute' },
    { name: 'tts_clear', label: 'TTS: clear the queue', description: 'Drops every message waiting to be read.', action: 'clear' },
    { name: 'tts_replay', label: 'TTS: replay', description: 'Reads the last message again.', action: 'replay' },
]);
export const VOLUME_STEP = 5;

export function createDeck({ link, log = () => {} } = {}) {
    let volume = 80;
    let known = false;
    let pending = Promise.resolve();
    const learn = (state) => {
        const v = Number(state?.volume);
        if (Number.isFinite(v) && v >= 0 && v <= 100) { volume = Math.round(v); known = true; }
    };
    async function send(params) {
        try {
            const r = await link.request('remote.control', params);
            learn(r?.state);
            return { ok: true, state: r?.state ?? null };
        } catch (e) {
            log('info', `remote.control ${params.action} failed: ${e?.code || e?.message}`);
            return { ok: false, error: e?.code || 'failed' };
        }
    }
    return {
        press(name) {
            const b = TTS_BUTTONS.find((x) => x.name === name);
            if (!b) return Promise.resolve({ ok: false, error: 'unknown_action' });
            return send({ what: 'tts', action: b.action });
        },
        /** One dial step is 5 %. Turns are sent one after another, so fast turning never goes backwards. */
        turn(ticks) {
            const n = Math.trunc(Number(ticks) || 0);
            if (!n) return Promise.resolve({ ok: true, volume });
            pending = pending.then(() => {
                volume = Math.max(0, Math.min(100, volume + n * VOLUME_STEP));
                return send({ what: 'tts', action: 'volume', value: volume });
            });
            return pending;
        },
        resetVolume() { volume = 80; return send({ what: 'tts', action: 'volume', value: volume }); },
        get state() { return { volume, known }; },
    };
}
