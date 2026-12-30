import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/*
 * The video of a TikTok post, uploaded to Discord (utils/platforms/tiktok.js downloadTikTokVideo). Its address comes out of the answers of
 * other services: it may not become a command, and nothing but the address of a video is taken. A script stands in for yt-dlp.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ttd-'));
const said = path.join(tmp, 'said'), stolen = path.join(tmp, 'stolen'), kept = path.join(tmp, 'videos');
const program = path.join(tmp, 'yt-dlp');
fs.writeFileSync(program, `#!/bin/sh
printf '%s\\n' "$@" > '${said}'
while [ $# -gt 0 ]; do
  if [ "$1" = -o ]; then printf 'a video' > "$2"; fi
  shift
done
[ ! -e '${path.join(tmp, 'broken')}' ]
`, { mode: 0o755 });
process.env.YTDLP_PATH = program;
process.env.YTDLP_CACHE_DIR = kept;
process.env.PATH = `${tmp}:${process.env.PATH}`;   // whoever starts "yt-dlp" by its name gets the same one
const { downloadTikTokVideo } = await import('../utils/platforms/tiktok.js');
test.beforeEach(() => { for (const f of [said, stolen]) fs.rmSync(f, { force: true }); });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('a video comes back as a file for Discord, and nothing is left on the disk', async () => {
    const video = 'https://www.tiktok.com/@some.one_1/video/7512345678901234567';
    assert.deepEqual(await downloadTikTokVideo(video), { buffer: Buffer.from('a video'), size: 7 });
    const args = fs.readFileSync(said, 'utf8').trim().split('\n');
    assert.deepEqual(args.slice(-2), ['--', video]);
    assert.ok(args.includes('--proxy'), 'TikTok goes through our own proxy, like every site but YouTube');
    assert.deepEqual(fs.readdirSync(kept), []);
});

test('text that would be a command, another site or an option is not taken', async () => {
    const id = '7512345678901234567';
    for (const address of [
        `https://www.tiktok.com/@x$(touch ${stolen})/video/${id}`,
        `https://www.tiktok.com/@x\`touch ${stolen}\`/video/${id}`,
        `https://www.tiktok.com/@x/video/${id}"; touch ${stolen}; echo "`,
        `https://www.tiktok.com/@x/video/${id}\n`,
        `http://127.0.0.1:1/@x/video/${id}`,
        `https://www.tiktok.com.example.com/@x/video/${id}`,
        '--exec=touch', '', null, undefined,
    ]) {
        assert.equal(await downloadTikTokVideo(address), null, String(address));
        assert.equal(fs.existsSync(stolen), false, `${address} ran as a command`);
        assert.equal(fs.existsSync(said), false, `${address} started yt-dlp`);
    }
});

test('a download that fails gives nothing and leaves no half file', async () => {
    fs.writeFileSync(path.join(tmp, 'broken'), '');
    assert.equal(await downloadTikTokVideo('https://www.tiktok.com/@x/video/1'), null);
    fs.rmSync(path.join(tmp, 'broken'));
    assert.deepEqual(fs.readdirSync(kept), []);
});
