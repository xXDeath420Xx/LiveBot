'use strict';
/*
 * Studio 0.2.23 (Wave F, gap #43): receipt printers and serial devices. The streamer adds each one in Studio (Tools tab) with
 * a name; CertiFried's steps only name it, so an address, a port or a COM port never comes from the server.
 *
 *   Steps   printer.print  { printer, text, align: left | center | right, bold, size: normal | tall | wide | double, feed (0-10), cut }
 *           serial.send    { device, text, mode: text | hex, ending: none | lf | crlf | cr }      capability 'printer'
 *   Kinds   escpos_tcp     an ESC/POS receipt printer on the network (raw port 9100)
 *           escpos_serial  an ESC/POS receipt printer on a COM port (USB-serial or Bluetooth serial)
 *           serial         any serial device (an Arduino, a sign, a relay board) on a COM port
 *   No extra drivers or native modules: TCP through node:net; COM ports through Windows' own mode.com (baud rate, 8N1) and
 *   then the port opened as a file (\\.\COM3). Nothing is read back from a device.
 *
 *   validateDevice(d) → { ok, value, error }    d = { id, name, kind, host, port, com, baud, width }
 *   escpos({ text, align, bold, size, feed, cut, width }) → Buffer     the bytes for one print job
 *   toAscii(text) → string           accents dropped, anything a basic printer font cannot print becomes ?
 *   serialBytes({ text, mode, ending }) → Buffer
 *   modeArgs(com, baud) → [args]     for mode.com
 *   createPrinters({ getList, net, fsImpl, spawnImpl, logger, now })
 *     .print(params) / .send(params) → { device, bytes }   codes: off, bad_params, not_found, failed, rate, busy
 *   At most 30 jobs a minute, one at a time per device.
 */
const netMod = require('node:net');
const fsMod = require('node:fs');
const { spawn } = require('node:child_process');
const { system32Path } = require('./win-paths');

const KINDS = Object.freeze(['escpos_tcp', 'escpos_serial', 'serial']);
const BAUDS = Object.freeze([1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200]);
const COM = /^COM([1-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-6])$/i;
const HOST = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*$/;
const err = (code, message) => Object.assign(new Error(message || code), { code });
const ESC = 0x1b;
const GS = 0x1d;
const SIZES = Object.freeze({ normal: 0x00, tall: 0x01, wide: 0x10, double: 0x11 });
const ALIGN = Object.freeze({ left: 0, center: 1, right: 2 });
const ENDINGS = Object.freeze({ none: '', lf: '\n', crlf: '\r\n', cr: '\r' });

function validateDevice(d = {}) {
    const kind = KINDS.includes(d.kind) ? d.kind : null;
    if (!kind) return { ok: false, error: 'Pick the kind of device.' };
    const name = String(d.name ?? '').replace(/\s+/g, ' ').trim();
    if (!/^[\w .()-]{1,40}$/.test(name)) return { ok: false, error: 'Give it a name of up to 40 letters, numbers, spaces, ( ) . _ or -.' };
    const id = /^[a-z0-9_-]{1,40}$/i.test(String(d.id || '')) ? String(d.id) : `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const out = { id, name, kind };
    if (kind === 'escpos_tcp') {
        out.host = String(d.host ?? '').trim();
        if (!HOST.test(out.host)) return { ok: false, error: 'Enter the printer\'s address, such as 192.168.1.50.' };
        const port = d.port === '' || d.port == null ? 9100 : Number(d.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'The port is 1 to 65535 (receipt printers use 9100).' };
        out.port = port;
    } else {
        out.com = String(d.com ?? '').trim().toUpperCase();
        if (!COM.test(out.com)) return { ok: false, error: 'Enter the COM port, such as COM3.' };
        const baud = d.baud === '' || d.baud == null ? 9600 : Number(d.baud);
        if (!BAUDS.includes(baud)) return { ok: false, error: `Pick a speed: ${BAUDS.join(', ')}.` };
        out.baud = baud;
    }
    if (kind !== 'serial') {
        const w = d.width === '' || d.width == null ? 32 : Number(d.width);
        out.width = [32, 42, 48].includes(w) ? w : 32;
    }
    return { ok: true, value: out };
}

function toAscii(text) {
    return String(text ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
        .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...')
        .replace(/\r\n?/g, '\n').replace(/\t/g, '    ')
        .replace(/[^\n\x20-\x7e]/g, '?');
}

function wrap(text, width) {
    const out = [];
    for (const para of text.split('\n')) {
        let line = '';
        for (const word of para.split(' ')) {
            if (word.length > width) { if (line) { out.push(line); line = ''; } for (let i = 0; i < word.length; i += width) out.push(word.slice(i, i + width)); continue; }
            if (!line) line = word; else if (line.length + 1 + word.length <= width) line += ` ${word}`; else { out.push(line); line = word; }
        }
        if (line || !para) out.push(line);
    }
    return out;
}

function escpos({ text = '', align = 'left', bold = false, size = 'normal', feed = 3, cut = true, width = 32 } = {}) {
    const sz = Object.hasOwn(SIZES, size) ? size : 'normal';
    const cols = sz === 'wide' || sz === 'double' ? Math.floor(width / 2) : width;
    const lines = wrap(toAscii(text).slice(0, 4000), cols).slice(0, 200);
    const f = Math.min(10, Math.max(0, Math.round(Number(feed) || 0)));
    const parts = [
        Buffer.from([ESC, 0x40]),                                        // ESC @  reset
        Buffer.from([ESC, 0x61, ALIGN[align] ?? 0]),                     // ESC a  align
        Buffer.from([ESC, 0x45, bold ? 1 : 0]),                          // ESC E  bold
        Buffer.from([GS, 0x21, SIZES[sz]]),                              // GS !   size
        Buffer.from(`${lines.join('\n')}\n`, 'ascii'),
        Buffer.from([GS, 0x21, 0x00, ESC, 0x45, 0x00, ESC, 0x61, 0x00]), // back to normal
    ];
    if (f) parts.push(Buffer.from([ESC, 0x64, f]));                      // ESC d n  feed n lines
    if (cut) parts.push(Buffer.from([GS, 0x56, 0x42, 0x00]));            // GS V 66 0  feed to the cutter and cut (partial)
    return Buffer.concat(parts);
}

function serialBytes({ text = '', mode = 'text', ending = 'lf' } = {}) {
    if (mode === 'hex') {
        const s = String(text).replace(/0x/gi, '').replace(/[\s,]+/g, '');
        if (!s || s.length % 2 || !/^[0-9a-f]+$/i.test(s) || s.length > 2048) throw err('bad_params', 'Hex bytes, such as 01 FF 0A (up to 1024)');
        return Buffer.from(s, 'hex');
    }
    const end = Object.hasOwn(ENDINGS, ending) ? ENDINGS[ending] : '\n';
    const body = toAscii(text).slice(0, 2000);
    if (!body && !end) throw err('bad_params', 'Nothing to send');
    return Buffer.from(body + end, 'ascii');
}

const modeArgs = (com, baud) => [`${com}:`, `BAUD=${baud}`, 'PARITY=N', 'DATA=8', 'STOP=1'];

function createPrinters({ getList = () => [], enabled = () => true, net = netMod, fsImpl = fsMod, spawnImpl = spawn, logger = null, now = () => Date.now(), timeoutMs = 8000, env = process.env } = {}) {
    let jobs = [];
    const busy = new Map();
    const find = (nm) => (getList() || []).find((d) => d.name.toLowerCase() === String(nm ?? '').trim().toLowerCase());

    function sendTcp(d, bytes) {
        return new Promise((resolve, reject) => {
            const s = net.connect({ host: d.host, port: d.port });
            const t = setTimeout(() => { s.destroy(); reject(err('failed', 'The printer did not answer')); }, timeoutMs);
            t.unref?.();
            s.on('error', (e) => { clearTimeout(t); reject(err('failed', e.code === 'ECONNREFUSED' ? 'The printer refused the connection' : `Could not reach the printer (${e.code || e.message})`)); });
            s.on('connect', () => s.end(bytes));
            s.on('close', (hadErr) => { clearTimeout(t); if (!hadErr) resolve(); });
        });
    }
    function setMode(d) {
        return new Promise((resolve) => {
            // H16: mode.com by its full System32 path; without a trusted %SystemRoot% the port keeps the speed it has
            const mode = system32Path('mode.com', env);
            if (!mode) { resolve(false); return; }
            const c = spawnImpl(mode, modeArgs(d.com, d.baud), { windowsHide: true, shell: false });
            const t = setTimeout(() => { try { c.kill(); } catch { /* gone */ } resolve(false); }, 5000);
            t.unref?.();
            c.on('error', () => { clearTimeout(t); resolve(false); });
            c.on('close', (code) => { clearTimeout(t); resolve(code === 0); });
        });
    }
    async function sendCom(d, bytes) {
        await setMode(d);   // a port that refuses mode.com may still take the default speed; the open below decides
        await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(err('failed', `${d.com} did not take the data in time`)), timeoutMs);
            t.unref?.();
            fsImpl.open(`\\\\.\\${d.com}`, 'w', (e, fd) => {
                if (e) { clearTimeout(t); reject(err('failed', e.code === 'ENOENT' ? `${d.com} does not exist on this PC` : e.code === 'EBUSY' || e.code === 'EACCES' ? `${d.com} is in use by another program` : `Could not open ${d.com}`)); return; }
                fsImpl.write(fd, bytes, 0, bytes.length, null, (we) => {
                    fsImpl.close(fd, () => {});
                    clearTimeout(t);
                    if (we) reject(err('failed', `Could not write to ${d.com}`)); else resolve();
                });
            });
        });
    }
    async function deliver(d, bytes) {
        if (!enabled()) throw err('off', 'Printers and serial devices are off in Studio (Tools tab)');
        const t = now();
        jobs = jobs.filter((x) => t - x < 60_000);
        if (jobs.length >= 30) throw err('rate', 'At most 30 jobs a minute');
        if (busy.get(d.id)) throw err('busy', `${d.name} is still busy`);
        jobs.push(t);
        busy.set(d.id, true);
        try {
            if (d.kind === 'escpos_tcp') await sendTcp(d, bytes); else await sendCom(d, bytes);
        } finally { busy.delete(d.id); }
        logger?.info?.('[printers] sent', { device: d.name, bytes: bytes.length });
        return { device: d.name, bytes: bytes.length };
    }
    return {
        async print(p = {}) {
            const d = find(p.printer);
            if (!d || d.kind === 'serial') throw err('not_found', 'No receipt printer with that name in Studio (Tools tab)');
            if (!String(p.text ?? '').trim()) throw err('bad_params', 'Nothing to print');
            return deliver(d, escpos({ text: p.text, align: p.align, bold: p.bold === true || p.bold === 'yes', size: p.size, feed: p.feed ?? 3, cut: p.cut !== false && p.cut !== 'no', width: d.width }));
        },
        async send(p = {}) {
            const d = find(p.device);
            if (!d) throw err('not_found', 'No serial device with that name in Studio (Tools tab)');
            return deliver(d, serialBytes({ text: p.text, mode: p.mode, ending: p.ending }));
        },
    };
}

module.exports = { KINDS, BAUDS, validateDevice, escpos, toAscii, wrap, serialBytes, modeArgs, createPrinters };
