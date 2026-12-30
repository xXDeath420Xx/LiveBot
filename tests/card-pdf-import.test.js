import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import sharp from 'sharp';
import { PdfError } from '../core/pdf-pages.js';
import { importCardPdf } from '../dashboard/services/card-pdf-import.js';
import { pruneCardMediaFiles, uploadNamesIn } from '../jobs/retention-sweeper.js';
const { PDFDocument, rgb } = createRequire(import.meta.url)('pdf-lib');

/*
 * A birthday card out of a PDF (dashboard/services/card-pdf-import.js). It imported nothing for months: the program that drew the pages is
 * not on the server, and nobody was told. The database is a stand-in; the PDF and its pages are real.
 */

const G = '100000000000000001', USER = '200000000000000001', baseUrl = 'https://example.test';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpi-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function world({ cards = [] } = {}) {
    const folder = fs.mkdtempSync(path.join(tmp, 'up-'));
    const w = { folder, asked: [], cards: [...cards], signatures: [] };
    w.db = { execute: async (sql, params) => {
        w.asked.push(sql.trim().split(/\s+/)[0]);
        if (/^SELECT id FROM birthday_cards/.test(sql)) return [w.cards.filter((c) => String(c.id) === String(params[0]) && c.guild === params[1])];
        if (/^INSERT INTO birthday_cards/.test(sql)) { const id = 40 + w.cards.length; w.cards.push({ id, guild: params[0], user: params[1], cover: params[5] }); return [{ insertId: id }]; }
        if (/^UPDATE birthday_cards/.test(sql)) { const c = w.cards.find((x) => x.id === params[1] && x.guild === params[2]); c.cover = params[0]; return [{ affectedRows: 1 }]; }
        if (/^INSERT INTO birthday_card_signatures/.test(sql)) { w.signatures.push({ card: params[0], who: params[1], name: params[2], picture: params[4] }); return [{}]; }
        throw new Error(sql);
    } };
    w.import = (pdf, more = {}) => importCardPdf({ db: w.db, pdf, guildId: G, userId: USER, folder, baseUrl, ...more });
    w.colour = async (link) => {
        assert.ok(link.startsWith(`${baseUrl}/uploads/`));
        const [r, g, b] = await sharp(path.join(folder, link.slice(`${baseUrl}/uploads/`.length))).resize(1, 1).raw().toBuffer();
        return ['red', 'green', 'blue'][[r, g, b].indexOf(Math.max(r, g, b))];
    };
    return w;
}
const COLOURS = { red: rgb(1, 0, 0), green: rgb(0, 1, 0), blue: rgb(0, 0, 1) };
async function pdf(...pages) {
    const doc = await PDFDocument.create();
    for (const p of pages) doc.addPage([300, 200]).drawRectangle({ x: 0, y: 0, width: 300, height: 200, color: COLOURS[p] });
    return Buffer.from(await doc.save());
}

test('the first page is the picture of the card, the others go on the board', async () => {
    const w = world();
    assert.deepEqual(await w.import(await pdf('red', 'green', 'blue')), { cardId: 40, text: 'Imported all 3 pages.' });
    assert.deepEqual([w.cards[0].guild, w.cards[0].user, await w.colour(w.cards[0].cover)], [G, USER, 'red']);
    assert.deepEqual(w.signatures.map((s) => [s.card, s.who, s.name]), [[40, 'imported_2', 'Page 2'], [40, 'imported_3', 'Page 3']]);
    assert.deepEqual(await Promise.all(w.signatures.map((s) => w.colour(s.picture))), ['green', 'blue']);
    assert.equal(fs.readdirSync(w.folder).some((f) => f.endsWith('.pdf')), false, 'the PDF itself is not kept in a public folder');
});

test('one page is both, and an existing card of this server gets the pages', async () => {
    const w = world({ cards: [{ id: 7, guild: G }] });
    assert.deepEqual(await w.import(await pdf('blue'), { cardId: 7 }), { cardId: 7, text: 'Imported the page.' });
    assert.equal(w.cards.length, 1);
    assert.equal(w.cards[0].cover, w.signatures[0].picture);
    assert.deepEqual(w.signatures.map((s) => s.name), ['Page 1']);
});

test('a card of another server is not touched, and nothing is read for it', async () => {
    const w = world({ cards: [{ id: 7, guild: '100000000000000002' }] });
    const read = () => assert.fail('not read');
    assert.deepEqual(await w.import(Buffer.from('%PDF-'), { cardId: 7, read }), { error: 'That card is not one of this server.' });
    assert.deepEqual(w.asked, ['SELECT']);
    assert.deepEqual(fs.readdirSync(w.folder), []);
});

test('what goes wrong is said in a sentence, and leaves no card behind', async () => {
    const w = world();
    const failing = (code) => ({ read: async () => { throw new PdfError(code); } });
    for (const [file, more, text] of [
        [null, {}, /^Choose a PDF file first\.$/], [Buffer.from('x'), { userId: 'robin' }, /Discord user ID, a number of 17 to 20 digits/],
        [Buffer.from('a picture'), {}, /^That file is not a PDF\.$/], [Buffer.from('%PDF-1.7 broken'), {}, /could not be read/],
        ...[['password', /asks for a password/], ['too_large', /larger than 50 MB/], ['too_slow', /took too long/], ['busy', /Another PDF is being read/]].map(([code, t]) => [Buffer.from('x'), failing(code), t]),
    ]) {
        const { error, text: ok } = await w.import(file, more);
        assert.match(error, text);
        assert.equal(ok, undefined);
    }
    assert.deepEqual([w.cards, w.signatures, fs.readdirSync(w.folder)], [[], [], []]);
    await assert.rejects(w.import(Buffer.from('x'), { read: async () => { throw new Error('disk full'); } }), /disk full/, 'a fault of ours is not blamed on the file');
});

test('a long or partly unreadable PDF says how much of it came through', async () => {
    const read = (pages, total) => ({ read: async () => ({ pages: Array(pages).fill(Buffer.from('x')), total }) });
    assert.equal((await world().import(Buffer.from('x'), read(60, 80))).text, 'Imported 60 of 80 pages. A PDF is read up to page 60.');
    assert.equal((await world().import(Buffer.from('x'), read(3, 4))).text, 'Imported 3 of 4 pages. The others could not be drawn.');
});

test('the pictures go when nothing points at them any more', async () => {
    const w = world();
    await w.import(await pdf('red', 'green', 'blue'));
    const files = fs.readdirSync(w.folder).sort();
    assert.equal(files.length, 3);
    const later = Date.now() + 3 * 864e5;
    const links = [w.cards[0].cover, ...w.signatures.map((s) => s.picture)];
    const sweep = (kept) => pruneCardMediaFiles({ dir: w.folder, refs: uploadNamesIn(kept), cardIds: new Set(), now: later });
    assert.deepEqual(await sweep(links), { deleted: 0 });
    assert.deepEqual(await sweep(links.slice(0, 2)), { deleted: 1 }, 'the page that was taken off the board');
    assert.deepEqual(await sweep([]), { deleted: 2 });
});
