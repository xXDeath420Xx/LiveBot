import os from 'node:os';

/**
 * Was this request made on this machine: the metrics collector, scripts/deploy.sh, the boot test, the stream relay?
 *
 * Requests from outside reach the app from 127.0.0.1 as well, through nginx, but nginx always says whom it asks for
 * (snippets/proxy-common.conf sets all three headers, over anything the visitor sent), and cf-edge passes that on.
 */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PASSED_ON = ['x-real-ip', 'x-forwarded-for', 'cf-connecting-ip'];

export const fromThisMachine = (req) => LOOPBACK.has(req?.socket?.remoteAddress || '') && !PASSED_ON.some((name) => req.headers?.[name]);

/** Is this one of our own public addresses: something on this machine that asked the public site? */
export const isOwnAddress = (ip, networks = os.networkInterfaces()) => !!ip && Object.values(networks).some((list) => list.some((a) => a.address === ip));
