import './fixtures/test-log-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { videoMessageTemplate } from '../jobs/tiktok-video-checker.js';

/* A TikTok creator's text is the live alert's when videos go to another channel; the page did not say so. */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHANNELS = [{ id: '1', name: 'videos', type: 0 }, { id: '2', name: 'live', type: 0 }];

test('the page says when the text is for live alerts only', async () => {
    const { parseHTML } = await import('linkedom');
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tt-')), 'p.ejs');
    fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/tiktok'))}) %>`);
    const see = (sub) => {
        const html = engine.renderFile(file, { guild: { id: '9', members: {} }, channels: CHANNELS, roles: [], tiktokConfig: {}, recentVideos: [], settings: {},
            tiktokSubs: [{ subscription_id: 5, username: 'some_name', custom_message: 'New video from {username}', tiktok_vod_notifications: 1, ...sub }] });
        const { document, window } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
        // As a browser does: a select has the value of its chosen option, a box is ticked by its attribute.
        for (const c of document.querySelectorAll('input[type=checkbox]')) Object.defineProperty(c, 'checked', { get: () => c.hasAttribute('checked') });
        for (const s of document.querySelectorAll('select')) Object.defineProperty(s, 'value', { get: () => (s.querySelector('option[selected]') || s.querySelector('option'))?.getAttribute('value') ?? '' });
        Object.assign(window, { document });
        const script = [...document.querySelectorAll('script')].map((s) => s.textContent).find((t) => t.includes('data-tt-live-only'));
        vm.runInNewContext(script, window);
        return !document.querySelector('[data-tt-sub] [data-tt-live-only]').hasAttribute('hidden');
    };
    for (const sub of [
        { video_announcement_channel_id: '1', announcement_channel_id: '2' },
        { video_announcement_channel_id: '1', announcement_channel_id: '1' },
        { video_announcement_channel_id: null, announcement_channel_id: '2' },
        { video_announcement_channel_id: '1', announcement_channel_id: null },
    ]) {
        const bot = videoMessageTemplate({ custom_message: 'x', video_announcement_channel_id: sub.video_announcement_channel_id, live_announcement_channel_id: sub.announcement_channel_id });
        assert.equal(see(sub), bot === null, JSON.stringify(sub));
    }
});
