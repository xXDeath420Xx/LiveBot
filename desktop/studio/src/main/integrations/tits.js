'use strict';
/*
 * T.I.T.S., the Twitch Integrated Throwing System (Studio 0.2.15, W3.6), through its public API: a WebSocket on 127.0.0.1,
 * ws://127.0.0.1:42069/websocket by default (T.I.T.S., Settings, API). No key is needed.
 *
 * Messages: { apiName: 'TITSPublicApi', apiVersion: '1.0', requestID, messageType, data }. Used: TITSItemListRequest,
 * TITSThrowItemsRequest { items: [id], delayTime, amountOfThrows, errorOnMissingID }, TITSTriggerListRequest,
 * TITSTriggerActivateRequest { triggerID }. The message names follow the VTube Studio style that T.I.T.S. copies; they were
 * checked against no published document, so the port is editable and failures say what T.I.T.S. answered.
 *
 *   createTits({ getSettings, logger, WebSocketImpl, timeoutMs })
 *     configure() | check() → { items: [name], triggers: [name] } | status() | close()
 *     handlers():
 *       tits.throw   { item (name or id; several separated by commas), count 1-100, delay 0.05-5 s }
 *       tits.trigger { trigger (name or id) }
 */
const { createLocalWs, checkPort, fail, nextId, byName } = require('./local-ws');

const API = { apiName: 'TITSPublicApi', apiVersion: '1.0' };

function createTits({ getSettings = () => ({}), logger = null, WebSocketImpl, timeoutMs = 3000 } = {}) {
    let sock = null;
    let port = null;
    let state = 'off';
    let detail = null;
    const settings = () => getSettings() || {};

    function socket() {
        const p = checkPort(settings().port, 42069);
        if (sock && port === p) return sock;
        if (sock) sock.close();
        port = p;
        sock = createLocalWs({ port: p, path: '/websocket', WebSocketImpl, timeoutMs, idOf: (m) => m?.requestID, name: 'T.I.T.S.' });
        return sock;
    }
    async function req(messageType, data) {
        if (!settings().enabled) throw fail('tits_off', 'T.I.T.S. is turned off in CertiFried Studio (Apps)');
        const requestID = nextId('tits');
        let r;
        try { r = await socket().request({ ...API, requestID, messageType, ...(data ? { data } : {}) }, requestID); } catch (e) { state = 'not_running'; detail = e.message; throw e; }
        state = 'connected'; detail = null;
        if (/error/i.test(String(r.messageType || ''))) throw fail('tits_error', String(r.data?.message || r.data?.errorMessage || 'T.I.T.S. refused the request').slice(0, 200));
        return r.data || {};
    }
    const items = async () => { const d = await req('TITSItemListRequest'); return (Array.isArray(d.items) ? d.items : []).map((x) => ({ id: String(x.ID ?? x.id ?? ''), name: String(x.name ?? '') })); };
    const triggers = async () => { const d = await req('TITSTriggerListRequest'); return (Array.isArray(d.triggers) ? d.triggers : []).map((x) => ({ id: String(x.ID ?? x.id ?? ''), name: String(x.name ?? '') })); };

    const api = {
        async configure() {
            if (!settings().enabled) { sock?.close(); sock = null; state = 'off'; detail = null; return api.status(); }
            try { await socket().open(); state = 'connected'; detail = null; } catch (e) { state = 'not_running'; detail = e.message; }
            return api.status();
        },
        async check() { return { items: (await items()).map((x) => x.name).slice(0, 300), triggers: (await triggers()).map((x) => x.name).slice(0, 300) }; },
        status: () => ({ enabled: !!settings().enabled, state: settings().enabled ? state : 'off', detail }),
        handlers: () => ({
            'tits.throw': async (p = {}) => {
                const all = await items();
                const wanted = String(p.item ?? '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 20);
                if (!wanted.length) throw fail('bad_params', 'name the item to throw');
                const ids = [];
                for (const w of wanted) {
                    const it = byName(all, w, 'name', 'id');
                    if (!it) throw fail('not_found', `No item "${w.slice(0, 60)}" in T.I.T.S.`);
                    ids.push(it.id);
                }
                const count = Math.max(1, Math.min(100, Math.round(Number(p.count) || 1)));
                const delay = Math.max(0.05, Math.min(5, Number(p.delay) || 0.1));
                await req('TITSThrowItemsRequest', { items: ids, delayTime: delay, amountOfThrows: count, errorOnMissingID: false });
                return { items: wanted, count };
            },
            'tits.trigger': async (p = {}) => {
                const t = byName(await triggers(), p.trigger, 'name', 'id');
                if (!t) throw fail('not_found', `No trigger "${String(p.trigger ?? '').slice(0, 60)}" in T.I.T.S.`);
                await req('TITSTriggerActivateRequest', { triggerID: t.id });
                return { trigger: t.name };
            },
        }),
        close() { sock?.close(); sock = null; },
    };
    return api;
}

module.exports = { createTits };
