// One library, one form, one limit: the Soundboard and VC sound drops play from the same clips (vc_sound_files), but until 2026-12-29 the
// second page and /admin vcsounds addsound had their own way in, with half the size and fewer formats.
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import pool from '../utils/db.js';
import { ALLOWED_EXT, MAX_BYTES, guildSoundsDir } from '../core/soundboard-manager.js';
import { handleAddsound } from '../commands/admin/admin-vcsounds-handler.js';
import vcSoundsRoutes from '../dashboard/routes/api/features/vc-sounds.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { dialogStandIn } from './fixtures/dialog.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manage = path.join(root, 'dashboard/views/partials/manage');
const engine = createViewEngine({ viewsDir: path.join(root, 'dashboard/views'), cache: false });
const G = '100000000000000001';
const MB = MAX_BYTES / 1024 / 1024;
after(async () => { fs.rmSync(guildSoundsDir(G), { recursive: true, force: true }); await pool.end().catch(() => {}); });

const PAGES = { soundboard: `/api/guilds/${G}/soundboard/sounds`, '_vc-sounds': `/api/guilds/${G}/vc-sounds` };   // page -> where its list comes from
const draw = async (page) => (await import('linkedom')).parseHTML(`<html><body>${engine.renderFile(path.join(manage, `${page}.ejs`), { guild: { id: G, name: 'Acme' } })}</body></html>`);

for (const [page, listUrl] of Object.entries(PAGES)) {
    test(`${page}: the form offers what the library takes, and the list is read again after an upload`, async () => {
        const { window, document } = await draw(page);
        const files = [...document.querySelectorAll('input[type="file"]')];
        assert.equal(files.length, 1, 'one form');
        assert.equal(files[0].getAttribute('accept'), ALLOWED_EXT.join(','));
        const text = document.querySelector('[data-sound-upload] .cf-section-desc').textContent;
        assert.match(text, new RegExp(`up to ${MB} MB each`));
        for (const ext of ALLOWED_EXT) assert.match(text, new RegExp(`\\b${ext.slice(1)}\\b`, 'i'), ext);

        const calls = [];   // without the section "Who may use it", which reads its own settings
        const fetch = async (url, o = {}) => { if (!/feature-config/.test(url)) calls.push([o.method || 'GET', url]); return { ok: true, status: 200, json: async () => ({ sounds: [], sound: { id: 1, name: 'horn' } }) }; };
        const ctx = vm.createContext({ window, document, fetch, FormData, CustomEvent: window.CustomEvent, setTimeout, console, CFDialog: dialogStandIn() });
        for (const s of document.querySelectorAll('script')) vm.runInContext(s.textContent, ctx);
        const settle = () => new Promise((r) => setTimeout(r, 20));
        await settle();
        assert.deepEqual(calls, [['GET', listUrl]]);

        const choose = (file) => {
            Object.defineProperty(files[0], 'files', { value: [file], configurable: true });
            files[0].dispatchEvent(new window.Event('change'));
            document.getElementById('sbUpload').dispatchEvent(new window.Event('click'));
            return settle();
        };
        await choose({ name: 'long.wav', size: MAX_BYTES + 1 });
        assert.equal(calls.length, 1, 'too big: not sent');
        assert.equal(document.getElementById('cfk-sb-status').textContent, `long.wav is over ${MB} MB.`);
        await choose(new File([new Uint8Array(8)], 'Air horn.webm'));
        assert.deepEqual(calls.slice(1), [['POST', `/api/guilds/${G}/soundboard/sounds`], ['GET', listUrl]]);
        assert.equal(document.getElementById('cfk-sb-status').textContent, '1 sound uploaded.');
    });
}

test('the clips API has no second way to add one', () => {
    const methods = new Set(vcSoundsRoutes.stack.flatMap((l) => (l.route ? Object.keys(l.route.methods) : [])));
    assert.deepEqual([...methods].sort(), ['delete', 'get', 'patch']);
});

test('/admin vcsounds addsound takes the same files as the Soundboard', async () => {
    const real = globalThis.fetch, execute = pool.execute;
    globalThis.fetch = async () => ({ ok: false, status: 404 });   // far enough: the format and the size were accepted
    let there = [];
    pool.execute = async () => [there];
    const add = async (name, size) => {
        const said = [];
        await handleAddsound({
            guild: { id: G }, guildId: G, user: { id: '100000000000000011' }, member: { id: '100000000000000011', permissions: { has: () => false } }, client: {}, deferReply: async () => {}, reply: async (p) => { said.push(p); }, editReply: async (p) => { said.push(p); },
            options: { getString: () => 'Horn', getAttachment: () => ({ name, size, url: 'https://cdn.example/x' }) },
        });
        return said.at(-1);
    };
    try {
        for (const ext of ALLOWED_EXT) assert.match(await add(`clip${ext}`, MAX_BYTES), /Couldn't download the file/, ext);
        assert.match(await add('clip.txt', 10), /Unsupported file type/);
        assert.match(await add('clip.mp3', MAX_BYTES + 1), new RegExp(`Max ${MB}MB`));
        there = [{ id: 1, name: 'horn', added_by: '100000000000000012' }];
        assert.match(await add('clip.mp3', 10), /added by someone else/, 'the same rule as /soundboard upload');
        there = [{ id: 1, name: 'horn', added_by: '100000000000000011' }];
        assert.match(await add('clip.mp3', 10), /Couldn't download the file/, 'their own clip may be replaced');
    } finally { globalThis.fetch = real; pool.execute = execute; }
});
