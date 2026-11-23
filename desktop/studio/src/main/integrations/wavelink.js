'use strict';
/*
 * Elgato Wave Link 3 (Studio 0.2.15, W3.6): the JSON-RPC 2.0 WebSocket the Stream Deck plugin uses, on 127.0.0.1. Wave Link
 * writes its port to %LOCALAPPDATA%\Packages\Elgato.WaveLink_g54w8ztgkx496\LocalState\ws-info.json; without that file the
 * ports 1884-1893 are tried. A port counts only when getApplicationInfo answers appID 'EWL'. The socket wants the Origin
 * header streamdeck://. No key is needed. Wave Link 1 and 2 used another protocol and are not supported.
 *
 * Elgato does not publish this API; it follows the open-source node-wave-link-sdk (getChannels, getMixes, setChannel, setMix).
 * Levels: Wave Link reports channel and mix levels either as 0-1 or 0-100; Studio takes 0-100 and sends the same scale back.
 *
 *   createWaveLink({ getSettings, logger, WebSocketImpl, readPortFile, ports, timeoutMs })
 *     configure() | check() → { channels: [name], mixes: [name] } | status() | close()
 *     handlers():
 *       wavelink.channel { channel, mix ('' = the channel itself), state: mute | unmute | toggle | '' , level: 0-100 | '' }
 *       wavelink.mix     { mix, state, level }
 */
const fs = require('node:fs');
const path = require('node:path');
const { createLocalWs, fail, byName } = require('./local-ws');

const PORTS = Array.from({ length: 10 }, (_, i) => 1884 + i);

function readWsInfo(env = process.env) {
    try {
        const p = path.join(env.LOCALAPPDATA || '', 'Packages', 'Elgato.WaveLink_g54w8ztgkx496', 'LocalState', 'ws-info.json');
        const port = Number(JSON.parse(fs.readFileSync(p, 'utf8')).port);
        return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
    } catch { return null; }
}

function createWaveLink({ getSettings = () => ({}), logger = null, WebSocketImpl, readPortFile = readWsInfo, ports = PORTS, timeoutMs = 1500 } = {}) {
    let sock = null;
    let nextId = 1;
    let state = 'off';
    let detail = null;
    const settings = () => getSettings() || {};

    async function rpc(s, method, params = {}, ms = 4000) {
        const id = nextId++;
        const r = await s.request({ jsonrpc: '2.0', method, params, id }, id, ms);
        if (r.error) throw fail('wavelink_error', String(r.error.message || 'Wave Link refused the request').slice(0, 200));
        return r.result || {};
    }

    async function connect() {
        if (sock?.connected) return;
        const filePort = readPortFile();
        const list = filePort ? [filePort, ...ports.filter((p) => p !== filePort)] : ports;
        for (const port of list) {
            const s = createLocalWs({ port, WebSocketImpl, timeoutMs, headers: { Origin: 'streamdeck://' }, idOf: (m) => m?.id, name: 'Wave Link' });
            try {
                const info = await rpc(s, 'getApplicationInfo', {}, 2000);
                if (info.appID !== 'EWL') { s.close(); continue; }
                sock = s;
                return;
            } catch { s.close(); }
        }
        throw fail('not_running', 'Wave Link 3 is not running');
    }

    async function ready() {
        if (!settings().enabled) throw fail('wavelink_off', 'Wave Link is turned off in CertiFried Studio (Apps)');
        try { await connect(); state = 'connected'; detail = null; } catch (e) { state = 'not_running'; detail = e.message; throw e; }
    }

    const channels = async () => { const r = await rpc(sock, 'getChannels'); return Array.isArray(r.channels) ? r.channels : []; };
    const mixes = async () => { const r = await rpc(sock, 'getMixes'); return Array.isArray(r.mixes) ? r.mixes : []; };
    /** Wave Link's own scale: 0-100 when any level it reported is over 1, else 0-1. */
    const scaleOf = (items) => (items.some((x) => Number(x.level) > 1 || (x.mixes || []).some((m) => Number(m.level) > 1)) ? 100 : 1);
    function levelFor(v, scale) {
        if (v === '' || v == null) return undefined;
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > 100) throw fail('bad_params', 'level must be 0 to 100');
        return scale === 100 ? Math.round(n) : Math.round(n) / 100;
    }
    const muteFor = (st, cur) => (st === 'mute' ? true : st === 'unmute' ? false : st === 'toggle' ? !cur : undefined);

    const api = {
        async configure() {
            if (!settings().enabled) { sock?.close(); sock = null; state = 'off'; detail = null; return api.status(); }
            try { await ready(); } catch { /* status says why */ }
            return api.status();
        },
        async check() {
            await ready();
            return { channels: (await channels()).map((c) => c.name).filter(Boolean), mixes: (await mixes()).map((m) => m.name).filter(Boolean) };
        },
        status: () => ({ enabled: !!settings().enabled, state: settings().enabled ? state : 'off', detail }),
        handlers: () => ({
            'wavelink.channel': async (p = {}) => {
                await ready();
                const list = await channels();
                const c = byName(list, p.channel, 'name', 'id');
                if (!c) throw fail('not_found', `No channel "${String(p.channel ?? '').slice(0, 60)}" in Wave Link`);
                const scale = scaleOf(list);
                const out = { id: c.id };
                if (p.mix) {
                    const allMixes = await mixes();
                    const m = byName(allMixes, p.mix, 'name', 'id');
                    if (!m) throw fail('not_found', `No mix "${String(p.mix).slice(0, 60)}" in Wave Link`);
                    const cur = (c.mixes || []).find((x) => x.id === m.id) || {};
                    const entry = { id: m.id };
                    const mute = muteFor(p.state, !!cur.isMuted);
                    const level = levelFor(p.level, scale);
                    if (mute !== undefined) entry.isMuted = mute;
                    if (level !== undefined) entry.level = level;
                    out.mixes = [entry];
                } else {
                    const mute = muteFor(p.state, !!c.isMuted);
                    const level = levelFor(p.level, scale);
                    if (mute !== undefined) out.isMuted = mute;
                    if (level !== undefined) out.level = level;
                }
                if (Object.keys(out).length === 1 && !out.mixes) throw fail('bad_params', 'choose mute, unmute, toggle or a level');
                await rpc(sock, 'setChannel', out);
                return { channel: c.name, ...(p.mix ? { mix: String(p.mix) } : {}) };
            },
            'wavelink.mix': async (p = {}) => {
                await ready();
                const list = await mixes();
                const m = byName(list, p.mix, 'name', 'id');
                if (!m) throw fail('not_found', `No mix "${String(p.mix ?? '').slice(0, 60)}" in Wave Link`);
                const out = { id: m.id };
                const mute = muteFor(p.state, !!m.isMuted);
                const level = levelFor(p.level, scaleOf(list));
                if (mute !== undefined) out.isMuted = mute;
                if (level !== undefined) out.level = level;
                if (Object.keys(out).length === 1) throw fail('bad_params', 'choose mute, unmute, toggle or a level');
                await rpc(sock, 'setMix', out);
                return { mix: m.name };
            },
        }),
        close() { sock?.close(); sock = null; },
    };
    return api;
}

module.exports = { createWaveLink, readWsInfo, WAVELINK_PORTS: PORTS };
