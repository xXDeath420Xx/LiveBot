'use strict';
/*
 * OBSBOT cameras (Studio 0.2.15, W3.6) through OBSBOT Center's OSC server on this PC (OBSBOT Center, Settings, OSC: turn it
 * on, pick UDP and note the port). Studio sends OSC 1.0 messages over UDP to 127.0.0.1 only. The commands are from OBSBOT's
 * "OBSBOT Center OSC" command table (obsbot_center_osc_definition, 2026-05-08); each takes the device number (0 = first
 * camera in OBSBOT Center) and then its value.
 *
 *   encodeOsc(address, args) → Buffer   args: [{ t: 'i', v }] | [{ t: 'f', v }] | [{ t: 's', v }]
 *   decodeOsc(buf) → { address, args }  (for the Connected reply)
 *   createObsbot({ getSettings, dgram, logger, timeoutMs })
 *     check()   sends /OBSBOT/WebCam/General/Connected and waits for ConnectedResp → { replied }
 *     status() | configure() | close()
 *     handlers():
 *       obsbot.preset   { preset 1-3, series: tiny | tail }   TriggerPreset
 *       obsbot.zoom     { zoom 0-100 }                         SetZoom
 *       obsbot.tracking { mode: off | normal | upper | closeup, series: tiny | tail | meet }   SetAiMode (Tiny, Tail);
 *                       Meet cameras (Meet 2, Meet SE, Meet 4K; 0.2.26) use Meet/SetAutoFraming instead: 0 off, 1 single,
 *                       2 group, and a second 1 while in single toggles close-up / upper body. The camera only reports
 *                       0/1/2, so upper = group then single (single is always entered as upper body), closeup = group,
 *                       single, single; meetStepMs apart (owner's Meet 2 and OBSBOT Center 2.0.16, 2026-11-24).
 *       obsbot.gimbal   { action: reset | up | down | left | right | stop, speed 1-100 }
 *       obsbot.power    { state: sleep | wake }                WakeSleep
 */
const dgramDefault = require('node:dgram');
const { checkPort, fail } = require('./local-ws');

const pad4 = (n) => (4 - (n % 4)) % 4;
function oscString(s) { const b = Buffer.from(`${s}\0`, 'utf8'); return Buffer.concat([b, Buffer.alloc(pad4(b.length))]); }

function encodeOsc(address, args = []) {
    if (!/^\/[\x21-\x7e]{1,120}$/.test(address)) throw fail('bad_params', 'bad OSC address');
    const parts = [oscString(address), oscString(`,${args.map((a) => a.t).join('')}`)];
    for (const a of args) {
        if (a.t === 'i') { const b = Buffer.alloc(4); b.writeInt32BE(Math.trunc(a.v)); parts.push(b); }
        else if (a.t === 'f') { const b = Buffer.alloc(4); b.writeFloatBE(Number(a.v)); parts.push(b); }
        else if (a.t === 's') parts.push(oscString(String(a.v)));
        else throw fail('bad_params', 'bad OSC argument');
    }
    return Buffer.concat(parts);
}

function readString(buf, at) {
    const end = buf.indexOf(0, at);
    if (end < 0) throw new Error('bad OSC string');
    return { s: buf.toString('utf8', at, end), next: end + 1 + pad4(end + 1 - at) };
}
function decodeOsc(buf) {
    const a = readString(buf, 0);
    const t = readString(buf, a.next);
    let at = t.next;
    const args = [];
    for (const c of t.s.slice(1)) {
        if (c === 'i') { args.push(buf.readInt32BE(at)); at += 4; } else if (c === 'f') { args.push(buf.readFloatBE(at)); at += 4; } else if (c === 's') { const r = readString(buf, at); args.push(r.s); at = r.next; } else break;
    }
    return { address: a.s, args };
}

const AI = { off: 0, normal: 1, upper: 2, closeup: 3 };

function createObsbot({ getSettings = () => ({}), dgram = dgramDefault, logger = null, timeoutMs = 1500, meetStepMs = 2000 } = {}) {
    let state = 'off';
    let detail = null;
    const settings = () => getSettings() || {};
    const device = () => Math.max(0, Math.min(3, Math.round(Number(settings().device) || 0)));

    function sendMsg(address, args, { waitFor = null } = {}) {
        if (!settings().enabled) return Promise.reject(fail('obsbot_off', 'OBSBOT is turned off in CertiFried Studio (Apps)'));
        const port = checkPort(settings().port, 16284);
        const msg = encodeOsc(address, args);
        return new Promise((resolve, reject) => {
            const sock = dgram.createSocket('udp4');
            let t = null;
            const done = (err, v) => { clearTimeout(t); try { sock.close(); } catch { /* ignore */ } if (err) reject(err); else resolve(v); };
            sock.on('error', (e) => done(fail('failed', e.message)));
            if (waitFor) sock.on('message', (b) => { try { const m = decodeOsc(b); if (m.address === waitFor) done(null, { replied: true, args: m.args }); } catch { /* not OSC */ } });
            sock.bind(0, '127.0.0.1', () => {
                sock.send(msg, port, '127.0.0.1', (err) => {
                    if (err) { done(fail('failed', err.message)); return; }
                    if (!waitFor) { done(null, { sent: true }); return; }
                    t = setTimeout(() => done(null, { replied: false }), timeoutMs);
                });
            });
        });
    }
    const two = (address, v) => sendMsg(address, [{ t: 'i', v: device() }, { t: 'i', v }]);
    const series = (s) => (s === 'tail' ? '/OBSBOT/Camera/Tail' : '/OBSBOT/WebCam/Tiny');
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const MEET = '/OBSBOT/WebCam/Meet/SetAutoFraming';
    const MEET_STEPS = { off: [0], normal: [2], upper: [2, 1], closeup: [2, 1, 1] };

    const api = {
        async configure() { if (!settings().enabled) { state = 'off'; detail = null; } return api.status(); },
        async check() {
            const r = await sendMsg('/OBSBOT/WebCam/General/Connected', [{ t: 'i', v: 0 }], { waitFor: '/OBSBOT/WebCam/General/ConnectedResp' });
            state = r.replied ? 'connected' : 'not_running';
            detail = r.replied ? null : 'OBSBOT Center did not answer. Turn on OSC in OBSBOT Center (UDP) and check the port.';
            return { replied: r.replied };
        },
        status: () => ({ enabled: !!settings().enabled, state: settings().enabled ? state : 'off', detail }),
        handlers: () => ({
            'obsbot.preset': async (p = {}) => {
                const n = Number(p.preset);
                if (![1, 2, 3].includes(n)) throw fail('bad_params', 'preset must be 1, 2 or 3');
                if (p.series === 'meet') throw fail('bad_params', 'Meet cameras have no preset positions; use AI tracking or zoom');
                await two(`${series(p.series)}/TriggerPreset`, n - 1);
                return { preset: n };
            },
            'obsbot.zoom': async (p = {}) => {
                const z = Number(p.zoom);
                if (!Number.isFinite(z) || z < 0 || z > 100) throw fail('bad_params', 'zoom must be 0 to 100');
                await two('/OBSBOT/WebCam/General/SetZoom', Math.round(z));
                return { zoom: Math.round(z) };
            },
            'obsbot.tracking': async (p = {}) => {
                if (!(p.mode in AI)) throw fail('bad_params', 'mode must be off, normal, upper or closeup');
                if (p.series === 'meet') {
                    const steps = MEET_STEPS[p.mode];
                    for (let i = 0; i < steps.length; i++) { if (i) await pause(meetStepMs); await two(MEET, steps[i]); }
                    return { tracking: p.mode, series: 'meet' };
                }
                await two(`${series(p.series)}/SetAiMode`, AI[p.mode]);
                return { tracking: p.mode };
            },
            'obsbot.gimbal': async (p = {}) => {
                const action = String(p.action || 'reset');
                if (action === 'reset') { await two('/OBSBOT/WebCam/General/ResetGimbal', 0); return { gimbal: 'reset' }; }
                const dir = { up: 'Up', down: 'Down', left: 'Left', right: 'Right' }[action];
                if (action === 'stop') { for (const d of ['Up', 'Left']) await two(`/OBSBOT/WebCam/General/SetGimbal${d}`, 0); return { gimbal: 'stop' }; }
                if (!dir) throw fail('bad_params', 'action must be reset, up, down, left, right or stop');
                const speed = Math.max(1, Math.min(100, Math.round(Number(p.speed) || 50)));
                await two(`/OBSBOT/WebCam/General/SetGimbal${dir}`, speed);
                return { gimbal: action, speed };
            },
            'obsbot.power': async (p = {}) => { await two('/OBSBOT/WebCam/General/WakeSleep', p.state === 'sleep' ? 0 : 1); return { power: p.state === 'sleep' ? 'sleep' : 'wake' }; },
        }),
        close() {},
    };
    return api;
}

module.exports = { createObsbot, encodeOsc, decodeOsc };
