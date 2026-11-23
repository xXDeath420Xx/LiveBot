'use strict';
/*
 * Lumia Stream (Studio 0.2.15, W3.6) through its Developer API on this PC: http://127.0.0.1:39231 (Lumia, Settings,
 * Advanced, Developers API). Lumia puts the token in the address (?token=); Studio keeps the token in Windows' secure
 * storage (secret dev:lumia:token) and never writes the address to its log.
 *
 *   createLumia({ getSettings, getSecret, request, logger })
 *     check()  → { commands: [name] }   (GET /api/retrieve)
 *     status() | configure() | close()
 *     handlers():
 *       lumia.command { command }                                    type chat-command
 *       lumia.color   { color '#rrggbb', brightness 0-100, durationMs, transitionMs }   type rgb-color
 *       lumia.default {}                                             type to-default
 *       lumia.tts     { text }                                       type tts
 */
const http = require('node:http');
const { checkPort, fail } = require('./local-ws');

const SECRET = 'dev:lumia:token';

/** One request to 127.0.0.1. Resolves { status, body }. */
function localRequest({ port, method, path, body, timeoutMs = 4000 }) {
    return new Promise((resolve, reject) => {
        const data = body == null ? null : Buffer.from(JSON.stringify(body));
        const r = http.request({ host: '127.0.0.1', port, method, path, timeout: timeoutMs, headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} }, (res) => {
            const chunks = [];
            let size = 0;
            res.on('data', (c) => { size += c.length; if (size <= 2 * 1024 * 1024) chunks.push(c); });
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        r.on('timeout', () => r.destroy(fail('timeout', 'Lumia Stream did not answer')));
        r.on('error', (e) => reject(e.code === 'timeout' ? e : fail('not_running', 'Lumia Stream is not running, or its Developers API is off')));
        if (data) r.write(data);
        r.end();
    });
}

function createLumia({ getSettings = () => ({}), getSecret = () => null, request = localRequest, logger = null } = {}) {
    let state = 'off';
    let detail = null;
    const settings = () => getSettings() || {};

    async function call(method, apiPath, body) {
        if (!settings().enabled) throw fail('lumia_off', 'Lumia Stream is turned off in CertiFried Studio (Apps)');
        const token = getSecret(SECRET);
        if (!token) { state = 'needs_key'; throw fail('needs_key', 'Paste your Lumia Stream token in Studio (Apps)'); }
        let r;
        try { r = await request({ port: checkPort(settings().port, 39231), method, path: `${apiPath}?token=${encodeURIComponent(token)}`, body }); } catch (e) { state = 'not_running'; detail = e.message; throw e; }
        if (r.status === 401 || r.status === 403) { state = 'needs_key'; throw fail('needs_key', 'Lumia Stream did not accept the token'); }
        if (r.status >= 400) throw fail('lumia_error', `Lumia Stream answered ${r.status}`);
        state = 'connected'; detail = null;
        try { return JSON.parse(r.body || '{}'); } catch { return {}; }
    }
    const send = (type, params) => call('POST', '/api/send', { type, params });

    const api = {
        async configure() { if (!settings().enabled) { state = 'off'; detail = null; } else { try { await api.check(); } catch { /* status says why */ } } return api.status(); },
        async check() {
            const r = await call('GET', '/api/retrieve');
            const opts = r?.data?.options || r?.options || {};
            const cmds = opts['chat-command']?.values || opts.chatCommand?.values || [];
            return { commands: (Array.isArray(cmds) ? cmds : []).map(String).slice(0, 300) };
        },
        status: () => ({ enabled: !!settings().enabled, state: settings().enabled ? state : 'off', detail, hasKey: !!getSecret(SECRET) }),
        handlers: () => ({
            'lumia.command': async (p = {}) => {
                const command = String(p.command ?? '').trim();
                if (!command || command.length > 100) throw fail('bad_params', 'name the Lumia command');
                await send('chat-command', { value: command });
                return { command };
            },
            'lumia.color': async (p = {}) => {
                const m = String(p.color ?? '').trim().match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
                if (!m) throw fail('bad_params', 'color must be #rrggbb');
                const n = (v, lo, hi, d) => { const x = Number(v); return v === '' || v == null || !Number.isFinite(x) ? d : Math.max(lo, Math.min(hi, Math.round(x))); };
                await send('rgb-color', { value: { r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16) }, brightness: n(p.brightness, 0, 100, 100), transition: n(p.transitionMs, 0, 60000, 0), duration: n(p.durationMs, 0, 600000, 0) });
                return { color: `#${m[1]}${m[2]}${m[3]}`.toLowerCase() };
            },
            'lumia.default': async () => { await send('to-default', {}); return { reset: true }; },
            'lumia.tts': async (p = {}) => {
                const text = String(p.text ?? '').trim().slice(0, 500);
                if (!text) throw fail('bad_params', 'the text is empty');
                await send('tts', { value: text });
                return { length: text.length };
            },
        }),
        close() {},
    };
    return api;
}

module.exports = { createLumia, localRequest, LUMIA_SECRET: SECRET };
