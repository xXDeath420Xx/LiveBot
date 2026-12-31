'use strict';
/*
 * One-time Local Key import from the streamer's own Tuya developer project (2026-12-31). The Smart Life app never shows a
 * light's Local Key; a free Tuya IoT project linked to the Smart Life account can read it. Studio calls this only when the
 * person chooses Import, uses the Access Secret for those few requests and keeps nothing but the Local Keys it returns
 * (as secrets, tuya.js). After that the lights need no cloud at all.
 *
 *   fetchTuyaLights({ accessId, accessSecret, region, deviceId?, request?, now? })
 *     → { lights: [{ id, name, key, category, model }], skipped: { other, subDevices } }
 *   REGIONS   { code: { host, label } }   the Tuya data centres (the project's must match the Smart Life account's)
 *
 * Requests (as tinytuya's Cloud.py, jasonacox/tinytuya): GET /v1.0/token?grant_type=1, then with a Device ID
 * /v1.0/devices/<id> (its uid) and /v1.0/users/<uid>/devices; without one /v1.0/iot-01/associated-users/devices (paged)
 * and /v1.3/iot-03/devices?source_type=tuyaUser&source_id=<uid> (paged) for each linked account. Signature: upper-case
 * hex HMAC-SHA256(secret, accessId + [access token] + t + "METHOD\n" + sha256(body) + "\n\n" + path?sorted query), t in ms.
 *
 * Only lights are kept (Tuya categories below); plugs, sensors and the like are counted in skipped.other, and lights
 * behind a hub (Zigbee or Bluetooth sub-devices, which cannot be reached on the network directly) in skipped.subDevices.
 * Only the hosts in REGIONS are ever called. The secret and token are never logged or put in an error.
 */
const https = require('node:https');
const crypto = require('node:crypto');
const { codeError } = require('./util');
const { DEVICE_ID, LOCAL_KEY } = require('./tuya-protocol');

const REGIONS = Object.freeze({
    us: { host: 'openapi.tuyaus.com', label: 'Western America' },
    'us-e': { host: 'openapi-ueaz.tuyaus.com', label: 'Eastern America' },
    eu: { host: 'openapi.tuyaeu.com', label: 'Central Europe' },
    'eu-w': { host: 'openapi-weaz.tuyaeu.com', label: 'Western Europe' },
    in: { host: 'openapi.tuyain.com', label: 'India' },
    sg: { host: 'openapi-sg.iotbing.com', label: 'Singapore' },
    cn: { host: 'openapi.tuyacn.com', label: 'China' },
});
// Tuya product categories that are lights: bulbs, strips, ambient, string, ceiling, fan lights, dimmers, motion, spot, solar.
const LIGHT_CATEGORIES = new Set(['dj', 'dd', 'fwd', 'dc', 'xdd', 'fsd', 'tgq', 'tgkg', 'gyd', 'sxd', 'tyndj', 'mbd', 'ddj', 'qjdcz']);
const ACCESS_ID = /^[A-Za-z0-9]{10,64}$/;
const ACCESS_SECRET = /^[A-Za-z0-9]{16,64}$/;
const MAX_PAGES = 20;

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
function signPath(path, query) {
    const keys = Object.keys(query || {}).sort();
    return keys.length ? `${path}?${keys.map((k) => `${k}=${query[k]}`).join('&')}` : path;
}
/** The request signature (exported for tests). */
function sign({ accessId, accessSecret, token = '', t, method, path, query, body = '' }) {
    const text = `${accessId}${token}${t}${method}\n${sha256(body)}\n\n${signPath(path, query)}`;
    return crypto.createHmac('sha256', accessSecret).update(text, 'utf8').digest('hex').toUpperCase();
}

function httpsJson({ host, path, headers, timeoutMs = 15000 }) {
    return new Promise((resolve, reject) => {
        let done = false;
        const finish = (fn, v) => { if (!done) { done = true; fn(v); } };
        const req = https.request({ host, port: 443, path, method: 'GET', headers: { Accept: 'application/json', ...headers }, agent: false }, (res) => {
            const chunks = [];
            let size = 0;
            res.on('data', (c) => { size += c.length; if (size > 4 * 1024 * 1024) { res.destroy(); finish(reject, codeError('cloud_error', 'Tuya sent too much data')); } else chunks.push(c); });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { json = null; }
                if (!json) finish(reject, codeError('cloud_error', `Tuya answered with something unexpected (HTTP ${res.statusCode})`));
                else finish(resolve, json);
            });
            res.on('error', () => finish(reject, codeError('cloud_error', 'The connection to Tuya broke')));
        });
        req.setTimeout(timeoutMs, () => { req.destroy(); finish(reject, codeError('cloud_error', 'Tuya did not answer in time')); });
        req.on('error', (e) => finish(reject, codeError('cloud_error', `Could not reach Tuya (${String(e?.code || 'error').slice(0, 30)})`)));
        req.end();
    });
}

/** Tuya's failure codes → what to do about them. */
function cloudFailure(json) {
    const code = String(json?.code ?? '');
    const msg = String(json?.msg || '').replace(/[\r\n]+/g, ' ').slice(0, 160);
    if (code === '1004' || /sign invalid/i.test(msg)) return codeError('cloud_error', 'Tuya refused the Access ID or Access Secret. Copy both again from your project\'s Overview, and check the data centre.');
    if (code === '1106' || /permission deny/i.test(msg)) return codeError('cloud_error', 'Tuya refused to list these devices. Check the data centre is the one your Smart Life account uses, and that the account is linked to the project (Devices, Link App Account).');
    if (code === '28841105' || code === '28841002' || code === '1010' || /subscri|expired|No permissions/i.test(msg)) {
        return codeError('cloud_error', `Tuya says the project cannot do this${msg ? ` ("${msg}")` : ''}. On iot.tuya.com, open the project's Service API and check IoT Core is subscribed and not expired (the free trial can be extended there).`);
    }
    if (code === '1100' || code === '1101' || /param/i.test(msg)) return codeError('cloud_error', `Tuya refused the request${msg ? ` ("${msg}")` : ''}. Check the Device ID.`);
    return codeError('cloud_error', `Tuya said: ${msg || `error ${code || 'unknown'}`}`);
}

async function fetchTuyaLights({ accessId, accessSecret, region, deviceId = '', request = httpsJson, now = Date.now } = {}) {
    const id = String(accessId ?? '').trim();
    const secret = String(accessSecret ?? '').trim();
    const dev = String(deviceId ?? '').trim();
    const reg = REGIONS[String(region ?? '').trim()];
    if (!ACCESS_ID.test(id)) throw codeError('bad_params', 'Enter the Access ID (Client ID) from your Tuya project');
    if (!ACCESS_SECRET.test(secret)) throw codeError('bad_params', 'Enter the Access Secret (Client Secret) from your Tuya project');
    if (!reg) throw codeError('bad_params', 'Choose your project\'s data centre');
    if (dev && !DEVICE_ID.test(dev)) throw codeError('bad_params', 'The Device ID is letters and numbers only (or leave it empty)');

    let token = '';
    async function get(path, query = {}) {
        const t = String(now());
        const headers = { client_id: id, sign: sign({ accessId: id, accessSecret: secret, token, t, method: 'GET', path, query }), t, sign_method: 'HMAC-SHA256' };
        if (token) headers.access_token = token;
        const keys = Object.keys(query).sort();
        const full = keys.length ? `${path}?${keys.map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k])}`).join('&')}` : path;
        const json = await request({ host: reg.host, path: full, headers });
        if (!json || json.success !== true) throw cloudFailure(json);
        return json.result;
    }

    const tok = await get('/v1.0/token', { grant_type: '1' });
    token = String(tok?.access_token || '');
    if (!token) throw codeError('cloud_error', 'Tuya did not give an access token');

    let rows = [];
    if (dev) {
        const info = await get(`/v1.0/devices/${dev}`);
        const uid = String(info?.uid || '');
        if (!uid) throw codeError('cloud_error', 'Tuya did not say which account that device belongs to. Check the Device ID and the data centre.');
        const list = await get(`/v1.0/users/${encodeURIComponent(uid)}/devices`);
        rows = Array.isArray(list) ? list : (list?.devices || list?.list || []);
    } else {
        const uids = new Set();
        let lastRow = '';
        for (let page = 0; page < MAX_PAGES; page++) {
            const r = await get('/v1.0/iot-01/associated-users/devices', lastRow ? { size: '50', last_row_key: lastRow } : { size: '50' });
            const items = r?.devices || r?.list || [];
            for (const d of items) { if (d?.uid) uids.add(String(d.uid)); if (d?.id) rows.push(d); }
            if (!r?.has_more || !r?.last_row_key) break;
            lastRow = String(r.last_row_key);
        }
        // Always read each linked account's own list too: it is the one sure to carry the keys and the hub of a sub-device.
        {
            for (const uid of [...uids].slice(0, 10)) {
                let last = '';
                for (let page = 0; page < MAX_PAGES; page++) {
                    const q = { page_size: '75', source_type: 'tuyaUser', source_id: uid };
                    if (last) q.last_row_key = last;
                    const r = await get('/v1.3/iot-03/devices', q);
                    rows.push(...(r?.list || r?.devices || []));
                    if (!r?.has_more || !r?.last_row_key) break;
                    last = String(r.last_row_key);
                }
            }
        }
        if (!rows.length && !uids.size) throw codeError('cloud_error', 'No Smart Life account is linked to this project yet. On iot.tuya.com open the project, Devices, Link App Account, and scan the code with the Smart Life app (or enter one of your Device IDs here).');
    }

    const lights = [];
    const skipped = { other: 0, subDevices: 0 };
    // One row per device: the same device can be in two lists, and only one of them may have its key.
    const byId = new Map();
    for (const d of rows.slice(0, 2000)) {
        const devId = String(d?.id || '');
        if (!DEVICE_ID.test(devId)) continue;
        const old = byId.get(devId) || {};
        const merged = { ...old };
        for (const [k, v] of Object.entries(d)) if (v !== '' && v != null) merged[k] = v;
        byId.set(devId, merged);
    }
    for (const [devId, d] of [...byId].slice(0, 1000)) {
        const key = String(d?.local_key || '');
        if (d.sub === true || d.gateway_id || d.node_id) { skipped.subDevices++; continue; }
        if (!LIGHT_CATEGORIES.has(String(d.category || '')) || !LOCAL_KEY.test(key)) { skipped.other++; continue; }
        lights.push({ id: devId, name: String(d.name || '').trim().slice(0, 80), key, category: String(d.category), model: String(d.product_name || d.model || '').trim().slice(0, 60) });
    }
    return { lights, skipped };
}

module.exports = { fetchTuyaLights, sign, REGIONS, LIGHT_CATEGORIES };
