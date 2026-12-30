/**
 * A small HTTP proxy inside our own process, for programs that open addresses by themselves: yt-dlp (utils/processPool.js) and ffmpeg
 * (core/outside-audio.js). They follow redirects and whatever a page or a playlist points to, so checking the address they are started
 * with is not enough. Through this proxy they reach public addresses only: the name is looked up here, the connection goes to the address
 * that was checked, and anything else is refused. The rule itself is utils/safe-fetch.js assertPublicUrl.
 *
 *   publicProxy()                  → 'http://127.0.0.1:<port>', started with the first call, one per process
 *   createPublicProxy({ check })   → the http.Server behind it, for the tests
 *
 * It runs in the bot's process and talks to servers of strangers: whatever they answer ends their own connection and nothing else.
 */
import http from 'node:http';
import net from 'node:net';
import logger from './logger.js';
import { assertPublicUrl } from './safe-fetch.js';

const IDLE_MS = 60_000;
const HEADERS_MAX = 64 * 1024;
// Meant for the next neighbour only, so not passed on (RFC 9110, section 7.6.1).
const HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const passedOn = (headers) => Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP.includes(name)));

export function createPublicProxy({ check = (address) => assertPublicUrl(address, { ports: null }) } = {}) {
    async function allowed(address) {
        try { return await check(address); } catch (err) {
            logger.info(`[PublicProxy] refused (${err.code || err.message}): ${address.slice(0, 200)}`);
            return null;
        }
    }

    // http://: the whole address stands in the first line
    const server = http.createServer({ maxHeaderSize: HEADERS_MAX }, async (req, res) => {
        const to = await allowed(req.url);
        if (!to) return res.writeHead(403).end();
        const failed = () => { if (res.headersSent) res.destroy(); else res.writeHead(502).end(); };
        const out = http.request({
            host: to.address, family: to.family, port: to.url.port || 80, method: req.method, path: to.url.pathname + to.url.search,
            headers: passedOn(req.headers), agent: false, maxHeaderSize: HEADERS_MAX, timeout: IDLE_MS,
        }, (answer) => {
            answer.on('error', failed);
            try { res.writeHead(answer.statusCode, passedOn(answer.headers)); } catch { answer.destroy(); return failed(); }   // a status or a header that is none
            return answer.pipe(res);
        });
        out.on('timeout', () => out.destroy(new Error('idle')));
        out.on('error', failed);
        out.on('close', () => { if (!res.headersSent) failed(); });   // "101 Switching Protocols" ends without an answer and without an error
        res.on('close', () => out.destroy());
        return req.pipe(out);
    });

    // https://: a tunnel to host:port
    server.on('connect', async (req, socket, head) => {
        const say = (line) => socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`);
        socket.on('error', () => socket.destroy());
        const to = await allowed(`https://${req.url}`);
        if (!to) return say('403 Forbidden');
        const out = net.connect({ host: to.address, family: to.family, port: Number(to.url.port) || 443 });
        let open = false;
        out.setTimeout(IDLE_MS, () => out.destroy(new Error('idle')));
        out.on('error', () => (open ? socket.destroy() : say('502 Bad Gateway')));
        socket.on('close', () => out.destroy());
        return out.on('connect', () => {
            open = true;
            socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
            if (head.length) out.write(head);
            out.pipe(socket);
            socket.pipe(out);
        });
    });
    return server;
}

let running = null;
export function publicProxy() {
    running ??= new Promise((resolve, reject) => {
        const server = createPublicProxy();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.unref();
            resolve(`http://127.0.0.1:${server.address().port}`);
        });
    }).catch((err) => { running = null; throw err; });
    return running;
}
