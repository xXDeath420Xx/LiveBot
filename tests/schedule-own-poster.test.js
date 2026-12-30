/*
 * A Twitch schedule on the streamer's own poster (core/schedule-own-poster.js): the picture stays as it is, the bot writes the times and
 * puts in the games. The pictures here are plain colours made for the test. Also where staff choose it (the Twitch schedules page and its
 * preview), what is posted when it cannot be drawn, and scripts/schedule-own-poster.mjs, which stores and removes one.
 */
import { previewWorld, GUILD, NEWS } from './fixtures/preview-world.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from 'canvas';
import { parseHTML } from 'linkedom';
import sharp from 'sharp';
import TwitchScheduleManager from '../core/twitch-schedule-manager.js';
import { DAYS, artLayout, drawOwnPoster, layoutsOf, ownPosterWeek, readOwnPoster } from '../core/schedule-own-poster.js';
import { collectServerImageRefs, pruneServerImageFiles } from '../core/server-image-uploads.js';
import { remember } from '../core/post-previews/outside.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { readFolder, remove, save, use } from '../scripts/schedule-own-poster.mjs';

const W = 600, ROW = 100, PLATE = '#102030', LOGO = '#00ff00';
const flat = (w, h, color) => { const c = createCanvas(w, h), x = c.getContext('2d'); x.fillStyle = color; x.fillRect(0, 0, w, h); return c.toBuffer('image/png'); };
const PICTURES = { plate: flat(W, 6 * ROW, PLATE), seven: flat(W, 7 * ROW, PLATE), logo: flat(120, 40, LOGO) };
const link = (n, guild = GUILD) => `https://example.test/uploads/schedule_${guild}_1700000000000_${n}.png`;
const FILES = { 0: PICTURES.plate, 1: PICTURES.seven, 2: PICTURES.logo };
const at = (i) => ({ time: [10, i * ROW + 40, 180, 50], line: i * ROW + 75, game: [220, i * ROW + 10, 360, 80] });
const describe = (more = {}) => ({
    plate: link(0), days: Object.fromEntries(DAYS.slice(0, 6).map((d, i) => [d, at(i)])), extra: { Sunday: { plate: link(1), ...at(6) } },
    logos: [{ category: '77', picture: link(2) }], times: { size: 30, colors: ['#ff0000', '#ff0000'], off: '#ff0000' }, games: { size: 60, color: '#ffff00' }, ...more,
});
const read = async (url) => FILES[url.match(/_(\d)\.png$/)[1]];
const stream = (more = {}) => ({ from: '10PM', to: '12AM', zone: 'CST', cancelled: false, category: null, name: 'Chess', ...more });

/** Draws a week and answers how many pixels of a region are not the poster's own. */
async function drawn(week, more) {
    const png = await drawOwnPoster(readOwnPoster(describe(more), GUILD).poster, new Map(Object.entries(week)), { read });
    if (!png) return null;
    const img = await loadImage(png), c = createCanvas(img.width, img.height), x = c.getContext('2d');
    x.drawImage(img, 0, 0);
    const { data } = x.getImageData(0, 0, img.width, img.height);
    const count = (x0, y0, w, h, is = (r, g, b) => r !== 0x10 || g !== 0x20 || b !== 0x30) => {
        let n = 0;
        for (let yy = y0; yy < y0 + h; yy++) for (let xx = x0; xx < x0 + w; xx++) { const i = (yy * img.width + xx) * 4; if (is(data[i], data[i + 1], data[i + 2])) n++; }
        return n;
    };
    return { width: img.width, height: img.height, count, left: (i, is) => count(10, i * ROW, 180, ROW, is), right: (i, is) => count(200, i * ROW, 400, ROW, is) };
}
const green = (r, g, b) => g > 200 && r < 40 && b < 40;
const lit = (r, g, b) => r + g + b > 0x60 + 30;   // letters and pictures; the soft shadow of a name may go past its box

test('a description is taken when it is complete, with pictures of the same server only', () => {
    const good = readOwnPoster(JSON.stringify(describe()), GUILD);
    assert.equal(good.problem, null);
    assert.deepEqual([...good.poster.logos.keys()], ['77']);
    assert.equal(good.poster.days.Monday.logo, 50, 'without a height of its own a logo stands in the middle');
    for (const [raw, why] of [
        [null, /no description/], ['{', /cannot be read/], [describe({ plate: link(0, '100000000000000002') }), /picture without times/], [describe({ plate: 'https://example.test/plate.png' }), /picture without times/],
        [describe({ days: {} }), /no days/], [describe({ days: { Mon: at(0) } }), /not a day/], [describe({ days: { Monday: { time: [0, 0, 1] } } }), /places of Monday/],
        [describe({ extra: { Monday: { plate: link(1), ...at(0) } } }), /cannot be an extra day/], [describe({ logos: [{ category: 'x', picture: link(2) }] }), /logo/],
    ]) {
        const { poster, problem } = readOwnPoster(raw, GUILD);
        assert.equal(poster, null); assert.match(problem, why);
    }
});

test('a week is told in the server\'s time, short, in order, with what was cancelled', () => {
    const seg = (start_time, end_time, category = { id: '77', name: 'Chess' }, title = 'x') => ({ start_time, end_time, category, title });
    const evening = seg('2026-03-03T04:00:00Z', '2026-03-03T06:30:00Z');
    const week = ownPosterWeek([evening, { ...evening }, seg('2026-03-02T20:00:00Z', null, null, '  My   title ')], [seg('2026-03-08T18:00:00Z', '2026-03-08T19:00:00Z')], 'America/Chicago', 'CST');
    assert.deepEqual([...week.keys()], ['Monday', 'Sunday']);
    assert.deepEqual(week.get('Monday'), [
        { from: '2PM', to: null, zone: 'CST', cancelled: false, category: null, name: 'My title' },
        { from: '10PM', to: '12:30AM', zone: 'CST', cancelled: false, category: '77', name: 'Chess' }]);
    assert.equal(week.get('Sunday')[0].cancelled, true);
});

test('only the boxes change: the time left, the logo or the name right, OFF and an empty box on a free day', async () => {
    const p = await drawn({ Monday: [stream({ category: '77' })], Tuesday: [stream({ category: '78', name: 'A game without a logo' })] });
    assert.deepEqual([p.width, p.height], [W, 6 * ROW]);
    assert.ok(p.left(0) > 200);
    assert.equal(p.right(0, green), 120 * 40, 'the logo as large as it is');
    assert.equal(p.right(1, green), 0);
    assert.ok(p.right(1, (r, g, b) => r > 200 && g > 200 && b < 90) > 500, 'the name in the colour for names');
    const free = p.left(2);
    assert.ok(free > 30 && free < p.left(0), 'OFF is less than a time');
    assert.equal(p.right(2, lit), 0);
    assert.equal(p.count(0, 0, 10, 6 * ROW) + p.count(190, 0, 10, 6 * ROW, lit) + p.count(0, 0, W, 8, lit), 0, 'nothing outside the boxes');
});

test('two streams, two games, long times and long names stay in their boxes', async () => {
    const p = await drawn({
        Monday: [stream({ from: '9:30AM', to: '12:30PM', category: '77' }), stream({ from: '10:30PM', to: '12:30AM', name: 'The long way home: a story in seven parts and an epilogue' })],
        Wednesday: [stream({ name: 'Supercalifragilisticexpialidociousness' })], Friday: [stream(), stream({ from: '1AM', to: '2AM' }), stream({ from: '3AM', to: '4AM' })],
    });
    assert.ok(p.right(0, green) > 500 && p.count(400, 0, 200, ROW, (r, g, b) => r > 200 && g > 200 && b < 90) > 100, 'both games are there');
    for (const i of [0, 2, 4]) {
        assert.ok(p.left(i) > 200);
        assert.equal(p.count(0, i * ROW, 9, ROW, lit) + p.count(192, i * ROW, 20, ROW, lit) + p.count(0, i * ROW, 190, 36, lit) + p.count(0, i * ROW + 95, W, 5, lit), 0, `row ${i}`);
        assert.equal(p.count(594, i * ROW, 6, ROW, lit), 0);
    }
});

test('a cancelled stream is crossed out, its game too unless it is played later that day', async () => {
    const white = (r, g, b) => r > 235 && g > 235 && b > 235;
    const p = await drawn({ Monday: [stream({ category: '77', cancelled: true })], Tuesday: [stream({ category: '77', cancelled: true }), stream({ from: '1AM', to: '2AM', category: '77' })] });
    assert.ok(p.left(0, white) > 100 && p.right(0, white) > 100);
    assert.equal(p.right(0, green), 0, 'the logo is faint');
    assert.ok(p.left(1, white) > 60);
    assert.equal(p.right(1, white), 0);
    assert.equal(p.right(1, green), 120 * 40);
});

test('a Sunday stream gets the poster with a seventh row, and only then', async () => {
    assert.equal((await drawn({ Monday: [stream()] })).height, 6 * ROW);
    const p = await drawn({ Sunday: [stream({ category: '77' })] });
    assert.equal(p.height, 7 * ROW);
    assert.equal(p.right(6, green), 120 * 40);
    assert.equal(await drawn({ Sunday: [stream()] }, { extra: {} }), null, 'a stream is never left out in silence');
});

// ── the post ───────────────────────────────────────────────────────────────

const soon = (days) => new Date(Date.now() + days * 86_400_000).toISOString();
const segments = [{ id: 'a', title: 'Chess with viewers', start_time: soon(1), end_time: soon(1.1), category: { id: '77', name: 'Chess' } }];
const row = (more = {}) => ({ id: 5, guild_id: GUILD, streamer_id: 3, username: 'pixelpal', platform_user_id: '9001', discord_channel_id: NEWS, is_enabled: 1, layout: 'own_poster', view_mode: 'weekly', background_mode: 'default', schedule_source: 'twitch', own_poster: JSON.stringify(describe({ days: Object.fromEntries(DAYS.map((d, i) => [d, at(i)])), extra: {}, plate: link(1) })), ...more });
/** The uploads as the disk would have them. */
function uploads(t, files = FILES) {
    const real = fs.promises.readFile;
    t.mock.method(fs.promises, 'readFile', async (file, ...rest) => {
        const m = String(file).match(/uploads[\\/]schedule_\d+_1700000000000_(\d)\.png$/);
        if (!m) return real(file, ...rest);
        if (!files[m[1]]) throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
        return files[m[1]];
    });
}
const sizeOf = async (buffer) => { const i = await loadImage(buffer); return [i.width, i.height]; };

test('the post has the poster and the same words for those who cannot see it; without the pictures it is the card with day rows', async (t) => {
    previewWorld();
    const m = new TwitchScheduleManager(null);
    const rows = await m.buildPost(row({ layout: 'rows' }), { segments }, []);
    uploads(t);
    const own = await m.buildPost(row(), { segments }, []);
    assert.deepEqual(await sizeOf(own.image), [W, 7 * ROW]);
    assert.equal(own.altText, rows.altText);
    assert.match(own.altText, /Chess with viewers/);
    assert.match(own.embed.toJSON().footer?.text ?? '', /this week/);
    t.mock.restoreAll();
    uploads(t, {});
    for (const broken of [row(), row({ own_poster: null }), row({ own_poster: '{' })]) {
        const post = await m.buildPost(broken, { segments }, []);
        assert.deepEqual(await sizeOf(post.image), await sizeOf(rows.image));
        assert.deepEqual(Buffer.compare(post.image, rows.image), 0, 'exactly the card it was before');
        assert.equal(post.altText, rows.altText);
    }
});

test('the regular round looks the description up, and does without before the migration', async (t) => {
    uploads(t);
    previewWorld({ rows: [[/SELECT own_poster FROM twitch_schedule_sync_config/, [{ own_poster: row().own_poster }]]] });
    const { own_poster: _, ...bare } = row();
    const m = new TwitchScheduleManager(null);
    assert.deepEqual(await sizeOf((await m.buildPost(bare, { segments }, [])).image), [W, 7 * ROW]);
    previewWorld({ rows: [[/SELECT own_poster FROM/, () => { throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' }); }]] });
    assert.ok((await m.buildPost(bare, { segments }, [])).image);
});

test('it can be chosen where there is a description, and nowhere else', async (t) => {
    const all = ['month', 'rows'];
    assert.deepEqual(layoutsOf(row(), all), ['month', 'rows', 'own_poster']);
    assert.deepEqual(layoutsOf(row({ own_poster: null }), all), all);
    assert.deepEqual([artLayout('own_poster'), artLayout('overlay')], ['rows', 'overlay']);

    uploads(t);
    const shown = async (saved) => {
        remember('schedule:9001', async () => ({ answered: true, segments, more: false }));
        const w = previewWorld({ rows: [[/FROM twitch_schedule_sync_config tss/, [saved]], [/FROM schedule_templates/, []]] });
        const out = await w.show('twitch-schedule', { id: 5, form: { layout: 'own_poster' } });
        assert.deepEqual(w.wrote, []);
        const { width, height } = await sharp(Buffer.from(out.messages[0].embeds[0].image.url.split(',')[1], 'base64')).metadata();
        return width / height;
    };
    assert.ok(Math.abs(await shown(row({ layout: 'rows' })) - W / (7 * ROW)) < 0.01, 'the preview is the poster');
    assert.ok(Math.abs(await shown(row({ layout: 'rows', own_poster: null })) - W / (7 * ROW)) > 0.01, 'without a description the form cannot ask for it');
});

test('the page offers it with a sentence, only to a schedule that has one', () => {
    const views = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'dashboard/views');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'own-poster-page-')), file = path.join(dir, 'p.ejs');
    fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/streaming'))}) %>`);
    const sync = (id, more) => ({ id, channel_id: NEWS, twitch_username: `streamer${id}`, is_enabled: 1, weekly_refresh: 0, sync_interval_minutes: 360, last_synced: null, events_coming: 0, events_waiting: 0, events_problem: null, events_missing: null, ...more });
    const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(file, {
        guild: { id: GUILD, name: 'Maple Hollow', icon: null, memberCount: 10 }, page: 'twitch-schedules', roles: [], channels: [{ id: NEWS, name: 'schedule', type: 0 }], voiceChannels: [],
        consolidatedStreamers: [], teamSubscriptions: [], scheduleTemplates: [], autoTrackConfigs: [], streamEndedSubs: [], settings: {}, twitchRoleSyncConfig: null, twitchRoleSyncMembers: [], twitchAnalyticsData: null,
        twitchScheduleSyncs: [sync(1, { has_own_poster: true, layout: 'own_poster' }), sync(2, { has_own_poster: false, layout: 'rows' })],
    });
    fs.rmSync(dir, { recursive: true, force: true });
    const { document } = parseHTML(`<html><body>${html}</body></html>`);
    const option = (id) => document.querySelector(`#sched-layout-${id} option[value="own_poster"]`);
    assert.ok(option(1).hasAttribute('selected'));
    assert.equal(option(2), null);
    assert.equal((html.match(/the bot only writes each day's times and puts in the games/g) ?? []).length, 1);
});

// ── storing one ────────────────────────────────────────────────────────────

function folder(t, change = (d) => d) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'own-poster-')), from = path.join(dir, 'from'), to = path.join(dir, 'uploads');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(from); fs.mkdirSync(to);
    fs.writeFileSync(path.join(from, 'plate.png'), PICTURES.plate); fs.writeFileSync(path.join(from, 'seven.png'), PICTURES.seven); fs.writeFileSync(path.join(from, 'chess.png'), PICTURES.logo);
    const d = describe({ plate: 'plate.png', extra: { Sunday: { ...at(6), plate: 'seven.png' } }, logos: [{ category: '77', picture: 'chess.png' }, { category: '79', picture: 'chess.png' }] });
    fs.writeFileSync(path.join(from, 'description.json'), JSON.stringify(change(d)));
    return { from, to };
}
/** One schedule in a table: what the statements of the script and of the upload rules need of it. */
function table(rowNow) {
    const run = async (sql, params = []) => {
        if (/information_schema/.test(sql)) return [params[0] === 'twitch_schedule_sync_config' && params[1] === 'own_poster' ? [{ 1: 1 }] : []];
        if (/^UPDATE/.test(sql)) {
            if (/own_poster = \?/.test(sql)) rowNow.own_poster = params[0];
            if (/own_poster = NULL/.test(sql)) rowNow.own_poster = null;
            if (/layout = \?/.test(sql)) { rowNow.layout = params[0]; rowNow.force_refresh = 1; }
            return [{ affectedRows: 1 }];
        }
        if (/LIKE \?/.test(sql)) return [String(rowNow.own_poster).includes(params[0].replace(/^%|%$/g, '').replace(/\\(.)/g, '$1')) ? [{ 1: 1 }] : []];
        return [[{ v: rowNow.own_poster }]];
    };
    return { execute: run, query: run };
}

test('a folder is stored as uploads of its server; a newer one and removing it take the old files away', async (t) => {
    const { from, to } = folder(t), sync = { id: 5, guild_id: GUILD, layout: 'rows', own_poster: null }, db = table(sync);
    await assert.rejects(use(db, sync, 'own_poster'), /stays as it is: there is no description/);
    await save(db, { ...sync }, from, { dir: to, base: 'https://example.test/', now: 1 });
    assert.equal(sync.layout, 'rows', 'storing one switches nothing');
    const files = () => fs.readdirSync(to).sort();
    assert.deepEqual(files(), [0, 1, 2].map((n) => `schedule_${GUILD}_1_${n}.png`));
    const { poster, problem } = readOwnPoster(sync.own_poster, GUILD);
    assert.equal(problem, null);
    assert.equal(poster.plate, `https://example.test/uploads/schedule_${GUILD}_1_0.png`);
    assert.equal(poster.logos.get('77').picture, poster.logos.get('79').picture, 'a picture used twice is stored once');

    // The nightly clean-up keeps what the description names, and takes it when the row is gone with its server.
    const old = Date.now() / 1000 - 3 * 86_400;
    for (const f of files()) fs.utimesSync(path.join(to, f), old, old);
    assert.equal((await pruneServerImageFiles({ dir: to, refs: await collectServerImageRefs({ db }) })).deleted, 0);

    await save(db, { ...sync }, from, { dir: to, now: 2 });
    assert.deepEqual(files(), [0, 1, 2].map((n) => `schedule_${GUILD}_2_${n}.png`));
    await use(db, sync, 'own_poster');
    assert.deepEqual([sync.layout, sync.force_refresh], ['own_poster', 1]);
    await assert.rejects(remove(db, sync, { dir: to }), /in use/);
    await use(db, sync, 'rows');
    const last = sync.own_poster;
    await remove(db, { ...sync }, { dir: to });
    assert.ok(last); assert.deepEqual([sync.own_poster, files()], [null, []]);

    fs.writeFileSync(path.join(to, `schedule_${GUILD}_3_0.png`), 'x'); fs.utimesSync(path.join(to, `schedule_${GUILD}_3_0.png`), old, old);
    assert.equal((await pruneServerImageFiles({ dir: to, refs: await collectServerImageRefs({ db }) })).deleted, 1);
});

test('a folder that lacks something is refused before anything is written', async (t) => {
    const { from, to } = folder(t, (d) => ({ ...d, plate: 'gone.png' }));
    assert.throws(() => readFolder(from), /description\.json: its picture without times is missing/);
    const sync = { id: 5, guild_id: GUILD, own_poster: null };
    await assert.rejects(save(table(sync), sync, from, { dir: to }), /missing/);
    assert.deepEqual([fs.readdirSync(to), sync.own_poster], [[], null]);
    assert.throws(() => readFolder(folder(t, (d) => ({ ...d, plate: '../plate.png' })).from), /missing/);
});
