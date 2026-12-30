import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { UPLOAD_LIMIT, refusedAsTooBig, uploadLimit, uploadSize } from '../core/upload-limit.js';
import { sendVideoPost } from '../jobs/tiktok-video-checker.js';
import { IMAGE_TOO_BIG, MAX_IMAGE_BYTES } from '../core/announcement-manager.js';
import { effectiveMaxMinutes } from '../core/voice-recording-mixer.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';

/*
 * MKT-7: Discord takes files up to 20 MB since September 2026. We stopped at 8 or 10 in several places, so TikTok videos
 * that would have fitted went out as a plain link.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIB = 1024 * 1024;

test('20 MB, 50 from boost level 2, 100 from level 3', () => {
    assert.equal(UPLOAD_LIMIT, 20 * MIB);
    assert.deepEqual([undefined, null, {}, { premiumTier: 0 }, { premiumTier: 1 }, { premiumTier: 2 }, { premiumTier: 3 }].map(g => uploadLimit(g) / MIB), [20, 20, 20, 20, 20, 50, 100]);
    assert.equal(uploadSize({ premiumTier: 2 }), '50 MB');
    assert.equal(MAX_IMAGE_BYTES, UPLOAD_LIMIT);
    assert.equal(IMAGE_TOO_BIG, 'That picture is over 20 MB.');
    assert.equal(effectiveMaxMinutes({ configured: 60 }), 60, 'an hour of voice fits an unboosted server');
});

test('a video Discord refuses for its size is posted as a link; any other error is not swallowed', async () => {
    const sent = [];
    const channel = (err) => ({ async send(m) { sent.push(m); if (m.files && err) throw err; return { id: '1' }; } });
    const post = { content: '<@&5> New TikTok', embeds: ['e'], files: ['video'] };
    const url = 'https://www.tiktok.com/@a/video/1';
    assert.ok(refusedAsTooBig({ code: 40005 }) && refusedAsTooBig({ status: 413 }) && !refusedAsTooBig(new Error('x')) && !refusedAsTooBig(null));
    await sendVideoPost(channel(), post, url);
    assert.deepEqual(sent.splice(0), [post]);
    await sendVideoPost(channel({ code: 40005, status: 413 }), post, url);
    assert.deepEqual(sent.splice(0)[1], { content: `<@&5> New TikTok\n${url}`, embeds: ['e'] });
    await sendVideoPost(channel({ status: 413 }), { files: ['video'] }, url);
    assert.deepEqual(sent.splice(0)[1], { content: url });
    await assert.rejects(sendVideoPost(channel({ code: 50013, status: 403 }), post, url), { code: 50013 });
    assert.equal(sent.length, 1, 'not tried again');
});

test('pages say the server\'s own limit, and no other file keeps a limit of Discord\'s', async () => {
    const hints = JSON.stringify(FEATURE_SPECS);
    assert.match(hints, /about 74 minutes without server boosts/);
    assert.match(hints, /files up to 20 MB, more in a server with boost level 2 or 3/);
    const page = fs.readFileSync(path.join(root, 'dashboard/views/partials/manage/tiktok.ejs'), 'utf8');
    const line = page.split('\n').find(l => l.includes('uploadSize'));
    assert.match(ejs.render(line, { uploadSize, guild: { premiumTier: 3 } }), /no bigger than 100 MB/);
    const announce = fs.readFileSync(path.join(root, 'dashboard/views/partials/manage/announce.ejs'), 'utf8').split('\n').filter(l => /upload(Size|Limit)/.test(l)).join('\n');
    const shown = ejs.render(announce, { uploadSize, uploadLimit });
    assert.equal((shown.match(/20 MB/g) || []).length, 3);
    assert.ok(shown.includes(`f.size > ${UPLOAD_LIMIT}`));
    for (const f of ['jobs/tiktok-video-checker.js', 'core/voice-recording-mixer.js', 'core/evidence-helpers.js', 'core/ticket-manager.js', 'core/privacy-manager.js', 'core/announcement-manager.js']) {
        assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /\b(7\.5|8|10|25|50|100) \* (1024 \* 1024|MIB)/, `${f}: use core/upload-limit.js`);
    }
});
