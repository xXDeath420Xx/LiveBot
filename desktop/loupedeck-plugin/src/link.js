/*
 * The way to CertiFried Studio: the same local bridge the Stream Deck plugin uses (Studio's bridge-server.js on
 * ws://127.0.0.1:<port>), with the port and token Studio writes to %LOCALAPPDATA%\CertiFried\studio-bridge.json while
 * "Let the Loupedeck plugin connect" is on (Studio, Tools). The file is read again every 10 seconds, so turning it on in
 * Studio, a new token or a new port is picked up without restarting anything. Nothing else on the PC is read, nothing is
 * written, and nothing leaves 127.0.0.1.
 *
 *   keyFilePath(env) → path
 *   readKeyFile(file, fsImpl) → { port, token } | null      (a malformed file counts as none)
 *   createLink({ client, file, fsImpl, setTimer, clearTimer }) → { start(), stop(), request(method, params), status }
 */
import fs from 'node:fs';
import path from 'node:path';

export function keyFilePath(env = process.env) {
    const base = env.LOCALAPPDATA || (env.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'Local') : '.');
    return path.join(base, 'CertiFried', 'studio-bridge.json');
}

export function readKeyFile(file, fsImpl = fs) {
    try {
        const j = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
        const port = Number(j?.port);
        const token = typeof j?.token === 'string' ? j.token.trim() : '';
        if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^sdk_[A-Za-z0-9_-]{16,128}$/.test(token)) return null;
        return { port, token };
    } catch { return null; }
}

export function createLink({ client, file = keyFilePath(), fsImpl = fs, setTimer = setInterval, clearTimer = clearInterval, everyMs = 10_000 } = {}) {
    let timer = null;
    let last = '';
    function check() {
        const k = readKeyFile(file, fsImpl);
        const sig = k ? `${k.port}:${k.token}` : '';
        if (sig === last) return;
        last = sig;
        client.configure(k || { port: 39720, token: '' });
    }
    return {
        start() { check(); if (!timer) { timer = setTimer(check, everyMs); timer?.unref?.(); } },
        stop() { if (timer) clearTimer(timer); timer = null; client.stop?.(); },
        request: (method, params) => client.request(method, params),
        check,
        get status() { return client.status; },
    };
}
