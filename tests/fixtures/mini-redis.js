/**
 * A Redis for tests, on a free loopback port: just the commands core/job-progress.js uses, so modules open their own connection
 * to it (REDIS_HOST / REDIS_PORT) and run unchanged. Start it before importing them.
 */
import net from 'node:net';

export async function miniRedis() {
    const data = new Map();   // key -> { value, until }
    const live = (k) => { const e = data.get(k); if (e && e.until <= Date.now()) data.delete(k); return data.get(k); };
    const bulk = (s) => (s == null ? '$-1\r\n' : `$${Buffer.byteLength(s)}\r\n${s}\r\n`);
    const commands = {
        info: () => bulk('redis_version:7.4.0\r\nloading:0\r\n'),
        set(k, v, ...opts) {
            const o = opts.map((x) => x.toUpperCase());
            if (o.includes('NX') && live(k)) return bulk(null);
            const ex = o.indexOf('EX');
            data.set(k, { value: v, until: ex < 0 ? Infinity : Date.now() + Number(opts[ex + 1]) * 1000 });
            return '+OK\r\n';
        },
        get: (k) => bulk(live(k)?.value),
        exists: (k) => `:${live(k) ? 1 : 0}\r\n`,
        del: (k) => `:${data.delete(k) ? 1 : 0}\r\n`,
        expire(k, s) { const e = live(k); if (e) e.until = Date.now() + Number(s) * 1000; return `:${e ? 1 : 0}\r\n`; },
    };
    const server = net.createServer((socket) => {
        let buf = '';
        socket.on('error', () => {});
        socket.on('data', (chunk) => {
            buf += chunk.toString('latin1');
            for (;;) {
                const head = buf.match(/^\*(\d+)\r\n/);
                if (!head) return;
                const args = [];
                let at = head[0].length;
                while (args.length < Number(head[1])) {
                    const len = buf.slice(at).match(/^\$(\d+)\r\n/);
                    if (!len || buf.length < at + len[0].length + Number(len[1]) + 2) return;   // the rest is still on its way
                    at += len[0].length;
                    args.push(Buffer.from(buf.slice(at, at + Number(len[1])), 'latin1').toString('utf8'));
                    at += Number(len[1]) + 2;
                }
                buf = buf.slice(at);
                const [name, ...rest] = args;
                socket.write(commands[name.toLowerCase()]?.(...rest) ?? '+OK\r\n');
            }
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return {
        port: server.address().port,
        /** The process that held this lock is gone: it is not renewed any more, and runs out. */
        expire: (key) => { data.delete(key); },
        close: () => server.close(),
    };
}
