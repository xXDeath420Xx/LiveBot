'use strict';
/*
 * VTube Studio (Studio 0.2.15, W3.6) through its public plugin API: a WebSocket on 127.0.0.1, port 8001 by default
 * (VTube Studio, Settings, "Start API"). The first time, VTube Studio shows a pop-up asking the streamer to allow
 * "CertiFried Studio"; the token it gives back is kept in Windows' secure storage (secret dev:vts:token) and never shown.
 *
 * Messages: { apiName: 'VTubeStudioPublicAPI', apiVersion: '1.0', requestID, messageType, data }.
 * Used: AuthenticationTokenRequest, AuthenticationRequest, HotkeysInCurrentModelRequest, HotkeyTriggerRequest,
 * AvailableModelsRequest, ModelLoadRequest, ExpressionStateRequest, ExpressionActivationRequest, MoveModelRequest.
 *
 *   createVtubeStudio({ getSettings, getSecret, setSecret, logger, WebSocketImpl, timeoutMs })
 *     configure()   connects while settings.integrations.vts.enabled
 *     check()       → { hotkeys: [name], models: [name], expressions: [name] } (asks for approval when there is no token)
 *     status()      { enabled, state: off | connected | not_running | needs_approval | error, detail }
 *     handlers()    vts.hotkey { hotkey } | vts.model { model } | vts.expression { expression, state: on | off }
 *                   | vts.move { x, y, rotation, size, seconds, relative }
 *     close()
 */
const { createLocalWs, checkPort, fail, nextId, byName } = require('./local-ws');

const API = { apiName: 'VTubeStudioPublicAPI', apiVersion: '1.0' };
const PLUGIN = { pluginName: 'CertiFried Studio', pluginDeveloper: 'CertiFried' };
const SECRET = 'dev:vts:token';

function createVtubeStudio({ getSettings = () => ({}), getSecret = () => null, setSecret = () => {}, logger = null, WebSocketImpl, timeoutMs = 3000 } = {}) {
    let sock = null;
    let port = null;
    let authed = false;
    let state = 'off';
    let detail = null;
    const settings = () => getSettings() || {};

    function socket() {
        const p = checkPort(settings().port, 8001);
        if (sock && port === p) return sock;
        if (sock) sock.close();
        port = p;
        authed = false;
        sock = createLocalWs({ port: p, WebSocketImpl, timeoutMs, idOf: (m) => m?.requestID, name: 'VTube Studio', onClose: () => { authed = false; } });
        return sock;
    }

    async function req(messageType, data = {}, ms) {
        const requestID = nextId('vts');
        const r = await socket().request({ ...API, requestID, messageType, data }, requestID, ms);
        if (r.messageType === 'APIError') {
            const code = Number(r.data?.errorID);
            // 8: the request needs authentication; 50/51: the token was refused or VTube Studio was told to forget it.
            if ([8, 50, 51, 52].includes(code)) { authed = false; throw fail('needs_approval', 'VTube Studio has not allowed CertiFried Studio yet'); }
            throw fail('vts_error', String(r.data?.message || 'VTube Studio refused the request').slice(0, 200));
        }
        return r.data || {};
    }

    async function auth({ ask = false } = {}) {
        if (authed && sock?.connected) return;
        let token = getSecret(SECRET);
        if (!token) {
            if (!ask) throw fail('needs_approval', 'Choose Connect in Studio (Apps) and allow CertiFried Studio in VTube Studio');
            // VTube Studio shows its own pop-up and waits for the streamer, so this can take a while.
            const r = await req('AuthenticationTokenRequest', PLUGIN, 60_000);
            token = r.authenticationToken;
            if (!token) throw fail('needs_approval', 'VTube Studio did not allow CertiFried Studio');
            setSecret(SECRET, String(token));
        }
        const a = await req('AuthenticationRequest', { ...PLUGIN, authenticationToken: token });
        if (!a.authenticated) {
            setSecret(SECRET, null);   // revoked in VTube Studio: ask again next time
            throw fail('needs_approval', 'VTube Studio no longer allows CertiFried Studio. Choose Connect again.');
        }
        authed = true;
    }

    async function ready(opts) {
        if (!settings().enabled) throw fail('vts_off', 'VTube Studio is turned off in CertiFried Studio (Apps)');
        try { await auth(opts); state = 'connected'; detail = null; } catch (e) { state = e.code === 'needs_approval' ? 'needs_approval' : 'not_running'; detail = e.message; throw e; }
    }

    const hotkeys = async () => (await req('HotkeysInCurrentModelRequest', {})).availableHotkeys || [];
    const models = async () => (await req('AvailableModelsRequest', {})).availableModels || [];
    const expressions = async () => (await req('ExpressionStateRequest', { details: false })).expressions || [];

    const api = {
        async configure() {
            if (!settings().enabled) { sock?.close(); sock = null; state = 'off'; detail = null; return api.status(); }
            try { await ready(); } catch { /* status says why */ }
            return api.status();
        },
        async check() {
            await ready({ ask: true });
            return { hotkeys: (await hotkeys()).map((h) => h.name).filter(Boolean).slice(0, 200), models: (await models()).map((m) => m.modelName).slice(0, 200),
                expressions: (await expressions()).map((x) => x.file).slice(0, 200) };
        },
        status: () => ({ enabled: !!settings().enabled, state: settings().enabled ? state : 'off', detail, hasToken: !!getSecret(SECRET) }),
        forget() { setSecret(SECRET, null); authed = false; sock?.close(); sock = null; state = settings().enabled ? 'needs_approval' : 'off'; },
        handlers: () => ({
            'vts.hotkey': async (p = {}) => {
                await ready();
                const h = byName(await hotkeys(), p.hotkey, 'name', 'hotkeyID');
                if (!h) throw fail('not_found', `No hotkey "${String(p.hotkey ?? '').slice(0, 60)}" on the current model`);
                await req('HotkeyTriggerRequest', { hotkeyID: h.hotkeyID });
                return { hotkey: h.name };
            },
            'vts.model': async (p = {}) => {
                await ready();
                const m = byName(await models(), p.model, 'modelName', 'modelID');
                if (!m) throw fail('not_found', `No model "${String(p.model ?? '').slice(0, 60)}"`);
                await req('ModelLoadRequest', { modelID: m.modelID });
                return { model: m.modelName };
            },
            'vts.expression': async (p = {}) => {
                await ready();
                const list = await expressions();
                const want = String(p.expression ?? '').trim().toLowerCase();
                const x = list.find((e) => String(e.file).toLowerCase() === want || String(e.file).toLowerCase() === `${want}.exp3.json` || String(e.name).toLowerCase() === want);
                if (!x) throw fail('not_found', `No expression "${String(p.expression ?? '').slice(0, 60)}" on the current model`);
                const active = p.state === 'toggle' ? !x.active : p.state !== 'off';
                await req('ExpressionActivationRequest', { expressionFile: x.file, active });
                return { expression: x.file, active };
            },
            'vts.move': async (p = {}) => {
                await ready();
                const n = (v, lo, hi) => (v === '' || v == null || !Number.isFinite(Number(v)) ? undefined : Math.max(lo, Math.min(hi, Number(v))));
                const data = { timeInSeconds: n(p.seconds, 0, 2) ?? 0.5, valuesAreRelativeToModel: !!p.relative, positionX: n(p.x, -1000, 1000), positionY: n(p.y, -1000, 1000), rotation: n(p.rotation, -360, 360), size: n(p.size, -100, 100) };
                await req('MoveModelRequest', data);
                return { moved: true };
            },
        }),
        close() { sock?.close(); sock = null; },
    };
    return api;
}

module.exports = { createVtubeStudio, VTS_SECRET: SECRET };
