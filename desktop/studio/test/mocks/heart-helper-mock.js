'use strict';
/*
 * A fake heart-ble-helper.exe (Studio 0.2.17 protocol) for heart-rate.js: a spawn() replacement that answers scan, paired,
 * probe, connect and disconnect from a simulated room of Bluetooth devices. No Bluetooth adapter is used.
 *
 *   const sim = fakeHeartHelper({ advertisers, paired, gatt, connectable })
 *     advertisers  [helper advertiser objects] what a scan hears (see heart-ble-helper.cs), changeable between calls
 *     paired       { le: [...], classic: [...] }   Windows' paired list
 *     gatt         { ADDRESS: ['1800', '180D', ...] }   what a probe finds; a missing address is unreachable
 *     connectable  Set of addresses that accept a heart-rate connect (default: every address with 180D in gatt)
 *   sim.spawn       pass as spawnImpl
 *   sim.sent        every request the reader sent
 *   sim.out(obj)    push a line from the helper (events)
 */
const { EventEmitter } = require('node:events');

const adv = (o) => ({
    address: 'AABBCCDDEEFF', addressType: 'random', name: '', rssi: -70, rssiMax: -70, seen: 3, connectable: true, scanResponse: false,
    uuids: [], hrIn: null, hr: false, manufacturers: [], serviceData: [], txPower: null, ...o,
});

function fakeHeartHelper({ advertisers = [], paired = { le: [], classic: [] }, gatt = {}, connectable = null } = {}) {
    const sim = { spawned: 0, sent: [], proc: null, advertisers, paired, gatt, connectable };
    const canConnect = (a) => (sim.connectable ? sim.connectable.has(a) : (sim.gatt[a] || []).includes('180D'));
    sim.spawn = () => {
        sim.spawned++;
        const p = new EventEmitter();
        p.stdout = new EventEmitter();
        p.stdout.setEncoding = () => {};
        p.stdin = new EventEmitter();
        p.stdin.write = (line) => {
            const m = JSON.parse(line);
            sim.sent.push(m);
            setImmediate(() => {
                if (m.op === 'scan') sim.out({ id: m.id, ok: true, devices: sim.advertisers.map((d) => ({ ...d })) });
                else if (m.op === 'paired') sim.out({ id: m.id, ok: true, le: sim.paired.le || [], classic: sim.paired.classic || [] });
                else if (m.op === 'probe') {
                    const s = sim.gatt[m.address];
                    if (!s) sim.out({ id: m.id, ok: true, address: m.address, name: '', reachable: false, status: 'unreachable', services: [], hr: false, measurement: false, battery: false, paired: false, ms: 4000 });
                    else sim.out({ id: m.id, ok: true, address: m.address, name: 'GATT name', reachable: true, status: 'success', services: s, hr: s.includes('180D'), measurement: s.includes('180D'), battery: s.includes('180F'), paired: false, ms: 600 });
                } else if (m.op === 'connect') {
                    if (canConnect(m.address)) { sim.out({ type: 'link', address: m.address, connected: true }); sim.out({ id: m.id, ok: true, name: 'Galaxy Watch8 Classic (6QNT)', battery: 80 }); }
                    else sim.out({ id: m.id, ok: false, error: 'unreachable', message: 'unreachable' });
                } else sim.out({ id: m.id, ok: true });
            });
            return true;
        };
        p.stdin.end = () => {};
        p.kill = () => p.emit('exit', 0);
        sim.proc = p;
        setImmediate(() => sim.out({ type: 'ready' }));
        return p;
    };
    sim.out = (o) => sim.proc.stdout.emit('data', `${JSON.stringify(o)}\n`);
    return sim;
}

module.exports = { fakeHeartHelper, adv };
