/**
 * Songs from other sites in the Discord music player. discord-player hands ffmpeg an address, and ffmpeg follows redirects and the parts
 * of a playlist by itself, wherever the site sends it. So such an address is opened through our own proxy (utils/public-proxy.js), which
 * reaches public addresses only, and the player gets the sound as a stream, not converted. What YouTube, SoundCloud and our own
 * resolvers serve stays an address, as before.
 *
 *   outsideAudio(address) → the address, or a Readable. index.js gives it to discord-player for every queue.
 */
import { spawn } from 'node:child_process';
import logger from '../utils/logger.js';
import { isResolverAudio } from '../utils/music-resolver-config.js';
import { publicProxy } from '../utils/public-proxy.js';

const KNOWN = /(?:^|\.)(?:googlevideo\.com|youtube\.com|sndcdn\.com|soundcloud\.com|soundcloud\.cloud)$/;
const UNUSED_MS = 60_000;

function isKnown(address) {
    if (isResolverAudio(address)) return true;
    try { return KNOWN.test(new URL(address).hostname); } catch { return false; }
}

export async function outsideAudio(address, { proxy = publicProxy } = {}) {
    if (typeof address !== 'string' || isKnown(address)) return address;
    const ff = spawn(process.env.FFMPEG_PATH || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin',
        '-http_proxy', await proxy(), '-protocol_whitelist', 'http,https,httpproxy,tcp,tls,crypto,data',   // no files, and no listening on a port
        '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
        '-i', address, '-map', '0:a:0', '-c', 'copy', '-f', 'nut', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const sound = ff.stdout;
    let said = '';
    ff.stderr.on('data', (d) => { said = (said + d).slice(-400); });
    ff.on('error', (err) => sound.destroy(err));
    ff.on('close', (code) => { if (code) logger.warn(`[Music] No sound from another site (${code}): ${said.trim()}`); });

    // The player closes its own end when a song is skipped, and sometimes never starts to read: ffmpeg ends with it.
    const unused = setTimeout(() => sound.destroy(), UNUSED_MS);
    unused.unref();
    const pipe = sound.pipe.bind(sound);
    sound.pipe = (to, options) => {
        clearTimeout(unused);
        to.once('close', () => sound.destroy());
        return pipe(to, options);
    };
    sound.on('close', () => { clearTimeout(unused); ff.kill('SIGKILL'); });
    return sound;
}
