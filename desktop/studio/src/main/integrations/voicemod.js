'use strict';
/*
 * Voicemod (Studio 0.2.15, W3.6) through the Voicemod Control API (control-api.voicemod.net): a WebSocket on 127.0.0.1 at
 * ws://127.0.0.1:<port>/v1, on the first of Voicemod's fixed ports that answers. Voicemod gives developers an API key; the
 * streamer pastes their own key in Studio, which keeps it in Windows' secure storage (secret dev:voicemod:key).
 *
 * Messages: { action, id, payload }; the first one must be registerClient { clientKey }. Replies carry the same id.
 *
 *   createVoicemod({ getSettings, getSecret, logger, WebSocketImpl, ports, timeoutMs })
 *     configure() | check() → { voices: [name], sounds: [name] } | status() | close()
 *     handlers():
 *       voicemod.voice  { voice: name or id | 'none' (no effect) | 'random' }
 *       voicemod.toggle { what: voice_changer | hear_myself | background | mute_mic, state: on | off | toggle }
 *       voicemod.sound  { sound: name or id }          voicemod.stop_sounds {}
 *       voicemod.beep   { state: on | off }            (the censor beep)
 *     on / off: Voicemod only offers toggles, so Studio toggles, reads the new value, and toggles again if needed.
 */
const { createLocalWs, fail, nextId, byName } = require('./local-ws');

const PORTS = [59129, 20000, 39273, 42152, 43782, 46667, 35679, 37170, 38501, 33952, 30546];
const SECRET = 'dev:voicemod:key';
const TOGGLES = { voice_changer: 'toggleVoiceChanger', hear_myself: 'toggleHearMyVoice', background: 'toggleBackground', mute_mic: 'toggleMuteMic' };

function createVoicemod({ getSettings = () => ({}), getSecret = () => null, logger = null, WebSocketImpl, ports = PORTS, timeoutMs = 1500 } = {}) {
    let sock = null;
    let registered = false;
    let state = 'off';
    let detail = null;
    const settings = () => getSettings() || {};

    async function connect() {
        if (sock?.connected && registered) return;
        const key = getSecret(SECRET);
        if (!key) throw fail('needs_key', 'Paste your Voicemod API key in Studio (Apps)');
        let last = null;
        for (const port of ports) {
            const s = createLocalWs({ port, path: '/v1', WebSocketImpl, timeoutMs, idOf: (m) => m?.id ?? m?.actionID ?? null, name: 'Voicemod', onClose: () => { registered = false; } });
            try {
                await s.open();
                const id = nextId('vm');
                const r = await s.request({ action: 'registerClient', id, payload: { clientKey: key } }, id, 3000);
                const st = r?.payload?.status ?? r?.actionObject?.status;
                if (st && (Number(st.code) >= 400 || st.description === 'error')) { s.close(); throw fail('needs_key', 'Voicemod did not accept the API key'); }
                sock = s;
                registered = true;
                return;
            } catch (e) {
                s.close();
                if (e.code === 'needs_key') throw e;
                last = e;
            }
        }
        throw fail('not_running', last?.code === 'timeout' ? 'Voicemod did not answer' : 'Voicemod is not running');
    }

    async function req(action, payload = {}) {
        const id = nextId('vm');
        const r = await sock.request({ action, id, payload }, id, 4000);
        return r?.actionObject ?? r?.payload ?? {};
    }

    async function ready() {
        if (!settings().enabled) throw fail('voicemod_off', 'Voicemod is turned off in CertiFried Studio (Apps)');
        try { await connect(); state = 'connected'; detail = null; } catch (e) { state = e.code === 'needs_key' ? 'needs_key' : 'not_running'; detail = e.message; throw e; }
    }

    const voices = async () => { const o = await req('getVoices'); return Array.isArray(o.voices) ? o.voices : []; };
    async function sounds() {
        const o = await req('getAllSoundboard');
        const out = [];
        for (const b of Array.isArray(o.soundboards) ? o.soundboards : []) {
            for (const s of Array.isArray(b.sounds) ? b.sounds : []) out.push({ id: String(s.id ?? s.Id ?? ''), name: String(s.name ?? s.Name ?? ''), board: String(b.name ?? b.Name ?? '') });
        }
        return out;
    }

    const api = {
        async configure() {
            if (!settings().enabled) { sock?.close(); sock = null; registered = false; state = 'off'; detail = null; return api.status(); }
            try { await ready(); } catch { /* status says why */ }
            return api.status();
        },
        async check() {
            await ready();
            return { voices: (await voices()).map((v) => v.friendlyName || v.id).slice(0, 300), sounds: (await sounds()).map((s) => s.name).filter(Boolean).slice(0, 300) };
        },
        status: () => ({ enabled: !!settings().enabled, state: settings().enabled ? state : 'off', detail, hasKey: !!getSecret(SECRET) }),
        handlers: () => ({
            'voicemod.voice': async (p = {}) => {
                await ready();
                const want = String(p.voice ?? '').trim();
                if (/^(none|off|nofx)$/i.test(want)) { await req('loadVoice', { voiceID: 'nofx' }); return { voice: 'none' }; }
                if (/^random$/i.test(want)) { await req('selectRandomVoice', { mode: 'AllVoices' }); return { voice: 'random' }; }
                const v = byName(await voices(), want, 'friendlyName', 'id');
                if (!v) throw fail('not_found', `No voice "${want.slice(0, 60)}" in Voicemod`);
                await req('loadVoice', { voiceID: v.id });
                return { voice: v.friendlyName || v.id };
            },
            'voicemod.toggle': async (p = {}) => {
                await ready();
                const action = TOGGLES[p.what];
                if (!action) throw fail('bad_params', 'what must be voice_changer, hear_myself, background or mute_mic');
                const want = p.state === 'on' ? true : p.state === 'off' ? false : null;
                let r = await req(action);
                if (want !== null && typeof r.value === 'boolean' && r.value !== want) r = await req(action);
                return { what: p.what, on: typeof r.value === 'boolean' ? r.value : null };
            },
            'voicemod.sound': async (p = {}) => {
                await ready();
                const s = byName(await sounds(), p.sound, 'name', 'id');
                if (!s) throw fail('not_found', `No sound "${String(p.sound ?? '').slice(0, 60)}" in your Voicemod soundboards`);
                await req('playMeme', { FileName: s.id, IsKeyDown: true });
                return { sound: s.name };
            },
            'voicemod.stop_sounds': async () => { await ready(); await req('stopAllMemeSounds'); return { stopped: true }; },
            'voicemod.beep': async (p = {}) => { await ready(); await req('setBeepSound', { badLanguage: p.state === 'off' ? 0 : 1 }); return { beep: p.state !== 'off' }; },
        }),
        close() { sock?.close(); sock = null; registered = false; },
    };
    return api;
}

module.exports = { createVoicemod, VOICEMOD_SECRET: SECRET, VOICEMOD_PORTS: PORTS };
