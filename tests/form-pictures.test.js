import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { fillIn, oldForm, openForm, sendForm } from './fixtures/sent-form.js';

/*
 * Forms people send pictures with: a report to staff, and the look of the Twitch schedule. Each is opened with its own button, answered,
 * and handed to its own reader. No database, no Discord; the downloads are answered below.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: staffContact } = await import('../events/staffContactInteraction.js');
const { handleScheduleBackground, handleScheduleStyleModal } = await import('../interactions/buttons/schedule_style.js');
const { PICTURE_MAX, savePicture, savePictureFrom } = await import('../core/event-card-picture.js');
const { serverImageName } = await import('../core/server-image-uploads.js');

const G = '200000000000000001', MEMBER = '300000000000000001', ROOM = '400000000000000001';
const cdn = (name) => `https://cdn.discordapp.com/ephemeral-attachments/1/2/${name}?ex=ffffffff`;
const real = { execute: pool.execute, query: pool.query, fetch: globalThis.fetch };
let rows, ran, posts;
const run = async (sql, params = []) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    ran.push([text, params]);
    return [rows(text) ?? (/^SELECT/i.test(text) ? [] : { affectedRows: 1, insertId: 7 })];
};
const downloads = (gone = []) => { globalThis.fetch = async (url) => (gone.some((n) => String(url).includes(n)) ? new Response('no', { status: 404 }) : new Response('bytes')); };
test.beforeEach(() => { ran = []; posts = []; rows = () => undefined; pool.execute = pool.query = run; globalThis.fetch = async () => { throw new Error('no network here'); }; });
test.after(async () => { Object.assign(pool, { execute: real.execute, query: real.query }); globalThis.fetch = real.fetch; await pool.end().catch(() => {}); });

const room = { id: ROOM, type: 0, send: async (m) => { posts.push(m); return { id: `80000000000000000${posts.length}`, url: 'u' }; } };
const base = () => ({ guildId: G, guild: { id: G, name: 'Test server', premiumTier: 0, channels: { cache: new Map([[ROOM, room]]) } }, user: { id: MEMBER, tag: 'kestrel', toString: () => `<@${MEMBER}>` }, member: { id: MEMBER, permissions: { has: () => true } } });
const open = (handler, more) => openForm(handler, { ...base(), ...more }), send = (handler, form) => sendForm(handler, base(), form);

test('a report to staff: the pictures are posted under it by the bot, and one without a name does not give the name away', async () => {
    rows = (sql) => (/FROM staff_contact_config/.test(sql) ? [{ reports_channel_id: ROOM }] : undefined);
    downloads(['lost']);
    for (const [button, answers] of [['staff_report_user', { reported_user: 'somebody', report_reason: 'They did it' }], ['staff_report_scam', { scammer: 'somebody', scam_details: 'They did it', scam_evidence: 'See the pictures' }]]) {
        posts.length = 0;
        const form = await open((i) => staffContact.execute(i), { customId: button }), hand = (more) => send((i) => staffContact.execute(i), fillIn(form, { ...answers, ...more }));
        await hand({});
        assert.equal(posts.length, 1, 'no pictures, no second message');

        await hand({ anonymous: true, pictures: ['Screenshot by Kestrel.PNG', 'notes'].map((name) => ({ name, url: cdn('a.png') })) });
        assert.deepEqual(posts[2].files.map((f) => f.name), ['picture-1.png', 'picture-2'], 'a file\'s own name can tell who sent it');
        assert.deepEqual([posts[2].reply.messageReference, posts[2].allowedMentions], ['800000000000000002', { parse: [] }]);
        assert.doesNotMatch(JSON.stringify(posts.slice(1)), /kestrel/i);

        const [partly] = await hand({ pictures: [{ name: 'a.png', url: cdn('a.png') }, { name: 'b.png', url: cdn('lost.png') }] });
        assert.match(partly.content, /One of your files could not be posted\. Send the staff a link to it instead\.$/);
        assert.equal(posts.at(-1).files.length, 1);
    }
});

test('the picture of a stream schedule is sent, and kept: Discord\'s own link to it stops working after a day', async () => {
    rows = (sql) => (/^SELECT \* FROM twitch_schedule_sync_config/.test(sql) ? [{ guild_id: G, layout: 'overlay', background_mode: 'default' }] : undefined);
    const saved = () => ran.find(([sql]) => sql.startsWith('UPDATE twitch_schedule_sync_config SET background_mode'))?.[1];
    const OURS = 'https://example.com/uploads/schedule_1_2_3.webp', kept = [];
    const save = async (guildId, file, options) => { kept.push([guildId, file.url, options]); return { url: OURS }; };
    for (const mode of ['style', 'upload']) {
        ran = [];
        const form = await open(handleScheduleBackground, { customId: `schedstyle_bg:${mode}` }), extra = mode === 'style' ? { extra: 'more roses' } : {};
        const said = await send((i) => handleScheduleStyleModal(i, { save }), fillIn(form, { value: [{ name: 'poster.png', url: cdn('poster.png') }], ...extra }));
        assert.deepEqual(saved(), [mode, OURS, extra.extra ?? null, G]);
        assert.deepEqual(kept.pop(), [G, cdn('poster.png'), { kind: 'schedule' }]);
        assert.match(said.at(-1).content, /This is how it will post/);

        ran = [];
        assert.deepEqual(await send((i) => handleScheduleStyleModal(i, { save: async () => ({ error: 'That is not a picture.' }) }), fillIn(form, { value: [{ name: 'x', url: cdn('x') }] })), [{ content: 'That is not a picture.' }]);
        assert.equal(saved(), undefined, 'nothing is saved then');

        await send(handleScheduleStyleModal, oldForm(form.custom_id, { value: ' https://example.com/old.png ', extra: '' }));
        assert.deepEqual(saved(), [mode, 'https://example.com/old.png', null, G], 'a form from before has a link in it');
        ran = [];
        assert.match((await send(handleScheduleStyleModal, oldForm(form.custom_id, { value: 'my picture' })))[0].content, /needs to be a link/);
        assert.equal(saved(), undefined);
    }
    ran = [];
    const words = await open(handleScheduleBackground, { customId: 'schedstyle_bg:prompt' });
    await send(handleScheduleStyleModal, fillIn(words, { value: 'red and black' }));
    assert.deepEqual(saved(), ['prompt', null, 'red and black', G]);
});

test('a kept picture lies where the nightly clean-up knows it, and one that is too large or gone says so', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-pictures-'));
    try {
        const png = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#336699' } }).png().toBuffer();
        const { url } = await savePicture(G, png, { kind: 'schedule', dir });
        assert.match(serverImageName(url), new RegExp(`^schedule_${G}_\\d+_\\d+\\.webp$`));
        globalThis.fetch = async () => new Response(png);
        const sent = await savePictureFrom(G, { url: cdn('a.png'), size: png.length }, { kind: 'schedule', dir });
        assert.deepEqual([Boolean(serverImageName(sent.url)), fs.readdirSync(dir).length], [true, 2]);
        assert.match((await savePictureFrom(G, { url: cdn('a.png'), size: PICTURE_MAX + 1 }, { dir })).error, /at most 8 MB/);
        downloads(['a.png']);
        assert.match((await savePictureFrom(G, { url: cdn('a.png'), size: 5 }, { dir })).error, /Send it again/);
        assert.equal(fs.readdirSync(dir).length, 2);
    } finally { fs.rmSync(dir, { recursive: true }); }
});
