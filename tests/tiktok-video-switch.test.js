/*
 * TikTok video posts have one switch (LIVE-8, 29 December 2026). The streamer's edit window and the command that edits a streamer wrote a column
 * nothing reads, so six creators had the videos "on" and got none, and seven saw "off" while their videos were posted.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { createRequire } from 'node:module';
import { parseHTML } from 'linkedom';
import { up } from '../migrations/632_one_tiktok_video_switch.js';

const qs = createRequire(createRequire(import.meta.url).resolve('express'))('qs');   // the parser express reads a form with

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const G = '100000000000000001', C = '100000000000000011';

/** Open the edit window for a streamer; → the document. */
function open(sub) {
    const guild = { id: G, members: { me: { displayName: 'Bot', displayAvatarURL: () => '' } } };
    const html = ejs.render(read('dashboard/views/partials/manage/edit-streamer-modal.ejs'), { guild, channels: [{ id: C, name: 'streams' }], roles: [], settings: {} }, { filename: path.join(root, 'dashboard/views/partials/manage/edit-streamer-modal.ejs'), views: [path.join(root, 'dashboard/views')] });
    const { document } = parseHTML(`<html><body>${html}</body></html>`);
    const window = document.defaultView;
    const context = vm.createContext({ document, window, console, CFPostPreview: { start() {} }, setTimeout, clearTimeout, location: { pathname: `/manage/${G}` }, fetch: async () => ({ ok: true, json: async () => ({}) }), Option: class {}, URL, JSON, FormData: class {} });
    for (const s of document.querySelectorAll('script:not([src])')) vm.runInContext(s.textContent, context);
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    const modal = document.getElementById('edit-streamer-modal');
    const button = document.createElement('button');
    button.setAttribute('data-streamer', JSON.stringify({ id: 1, name: 'pixelpal', subscriptions: [{ subscription_id: 81, streamer_id: 1, platform_username: 'pixelpal', delete_on_end: 1, ...sub }] }));
    const event = new window.Event('show.bs.modal');
    event.relatedTarget = button;
    modal.dispatchEvent(event);
    return document;
}
/** What a browser sends for the video switch: hidden fields always, a box only when it is ticked. */
const sent = (document) => qs.parse([...document.querySelectorAll('#subscriptions-container input')]
    .filter((i) => i.name && (i.type === 'hidden' || (i.type === 'checkbox' && i.checked)))
    .map((i) => `${encodeURIComponent(i.name)}=${encodeURIComponent(i.value || 'on')}`).join('&')).subscriptions?.['81'] || {};
/** The value the save writes, by the line in dashboard/server.js; null leaves the switch as it is. */
const written = new Function('subData', `return ${read('dashboard/server.js').match(/(subData\.tiktok_vod_notifications === undefined \?[^\n]*?),\r?\n/)[1]};`);

test('the window shows the switch the video check reads, and saves it', () => {
    for (const on of [1, 0]) {
        const document = open({ platform: 'tiktok', tiktok_vod_notifications: on, notify_videos: on ? 0 : 1 });
        const box = document.getElementById('sub-notify-videos-81');
        assert.equal(!!box.checked, !!on, `shown ${on ? 'on' : 'off'}`);
        assert.equal(written(sent(document)), on, 'saving without a change changes nothing');
        box.checked = !on;
        assert.equal(written(sent(document)), on ? 0 : 1);
    }
});

test('another platform, or a page that was open before this change, does not touch the switch', () => {
    assert.equal(written(sent(open({ platform: 'twitch', tiktok_vod_notifications: 0 }))), null);
    assert.equal(written({ notify_videos: 'on' }), null);
    assert.match(read('dashboard/server.js'), /tiktok_vod_notifications = COALESCE\(\?, tiktok_vod_notifications\),/);
});

test('there is one switch: nothing in the pages and commands knows the other one any more', () => {
    const files = [];
    const walk = (dir) => { for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) { const f = `${dir}/${e.name}`; if (e.isDirectory()) { if (e.name !== 'node_modules') walk(f); } else if (/\.(js|ejs)$/.test(e.name)) files.push(f); } };
    walk('dashboard'); walk('commands');
    assert.deepEqual(files.filter((f) => read(f).includes('notify_videos')), []);
    assert.match(read('jobs/tiktok-video-checker.js'), /sub\.tiktok_vod_notifications = 1/);
});

test('migration 632: who asked in the window gets the videos from now on, and a second run brings nothing back', async () => {
    const rows = [{ notify: 1, on: 0, from: null }, { notify: 1, on: 1, from: null }, { notify: 0, on: 1, from: null }, { notify: 0, on: 0, from: null }];
    const db = { query: async (sql) => {
        assert.match(sql, /WHERE s\.platform = 'tiktok' AND sub\.notify_videos = 1/);
        for (const r of rows.filter((x) => x.notify)) {
            if (/SET sub\.notify_videos = 0/.test(sql)) r.notify = 0;
            else if (/COALESCE\(sub\.tiktok_vod_notifications, 0\) = 0/.test(sql) && !r.on) { r.on = 1; r.from ??= 'now'; }
        }
        return [{}];
    } };
    await up(db);
    assert.deepEqual(rows.map((r) => [r.on, r.from]), [[1, 'now'], [1, null], [1, null], [0, null]]);
    rows[0].on = 0; rows[1].on = 0;   // the servers switch them off
    await up(db);
    assert.deepEqual(rows.map((r) => r.on), [0, 0, 1, 0]);
});
