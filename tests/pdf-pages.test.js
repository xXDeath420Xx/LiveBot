import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import sharp from 'sharp';
import { PDF_LIMITS, PdfError, pdfPages } from '../core/pdf-pages.js';
const { PDFDocument, PDFName, PDFString, rgb } = createRequire(import.meta.url)('pdf-lib');

/*
 * The pages of a stranger's PDF as pictures (core/pdf-pages.js): in order, not endless, and drawn by a process that can reach nothing of
 * ours. The PDFs are made here.
 */

const RED = [1, 0, 0], GREEN = [0, 1, 0], BLUE = [0, 0, 1];
async function made(colours, { size = [600, 300], change = null } = {}) {
    const doc = await PDFDocument.create();
    for (const c of colours) doc.addPage(size).drawRectangle({ x: 0, y: 0, width: size[0], height: size[1], color: rgb(...c) });
    change?.(doc);
    return Buffer.from(await doc.save());
}
/** Size, and which of red, green and blue the middle has. */
async function look(picture) {
    const { width, height, format } = await sharp(picture).metadata();
    const pixel = await sharp(picture).extract({ left: Math.floor(width / 2), top: Math.floor(height / 2), width: 1, height: 1 }).raw().toBuffer();
    return [format, width, height, [...pixel.subarray(0, 3)].map((v) => (v > 200 ? 1 : v < 60 ? 0 : v))];
}
const fails = (pdf, code, limits) => assert.rejects(pdfPages(pdf, limits), (err) => err instanceof PdfError && err.code === code, code);

test('every page becomes a picture, in order and large enough to read', async () => {
    const { pages, total } = await pdfPages(await made([RED, GREEN, BLUE]));
    assert.equal(total, 3);
    assert.deepEqual(await Promise.all(pages.map(look)), [RED, GREEN, BLUE].map((c) => ['jpeg', 1600, 800, c]));
    const tall = await pdfPages(await made([BLUE], { size: [595, 842] }));
    assert.deepEqual((await look(tall.pages[0])).slice(1, 3), [1131, 1600]);
});

test('text is drawn, also with a font that the file does not bring along', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 200]).drawText('Happy birthday', { x: 20, y: 90, size: 40 });
    const { pages: [page] } = await pdfPages(Buffer.from(await doc.save()));
    const { channels: [c] } = await sharp(page).stats();
    assert.ok(c.min < 40 && c.max > 250 && c.mean > 200, 'dark letters on white');
});

test('a long file is read up to a limit, and the number of its pages is told', async () => {
    const { pages, total } = await pdfPages(await made([RED, GREEN, BLUE]), { maxPages: 2 });
    assert.deepEqual([pages.length, total], [2, 3]);
    assert.ok(PDF_LIMITS.timeoutMs <= 60_000, 'the site in front of us gives up after 100 seconds');
});

test('what cannot be read says why', async () => {
    const pdf = await made([RED]);
    for (const none of [Buffer.alloc(0), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('push graphic-context'), 'text', null]) await fails(none, 'not_pdf');
    await fails(pdf, 'too_large', { maxBytes: 100 });
    await fails(Buffer.from('%PDF-1.7\nnothing that makes sense'), 'unreadable');
    await fails(pdf, 'too_slow', { timeoutMs: 1 });
    const locked = `%PDF-1.4\n1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1>>\nendobj\n3 0 obj\n<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>\nendobj\n`
        + `4 0 obj\n<</Filter/Standard/V 1/R 2/O<${'11'.repeat(32)}>/U<${'22'.repeat(32)}>/P -44>>\nendobj\ntrailer\n<</Root 1 0 R/Encrypt 4 0 R/ID[<${'33'.repeat(16)}><${'33'.repeat(16)}>]>>\n%%EOF`;
    await fails(Buffer.from(locked), 'password');
});

test('nothing that a file names is loaded, and no script in it runs', async () => {
    const visits = [];
    const site = http.createServer((req, res) => { visits.push(req.url); res.end('x'); }).listen(0, '127.0.0.1');
    await new Promise((ok) => site.once('listening', ok));
    const there = (name) => `http://127.0.0.1:${site.address().port}/${name}`;
    try {
        const { pages } = await pdfPages(await made([GREEN], { change: (doc) => {
            const { context } = doc;
            const ref = (o) => context.register(context.obj(o));
            const text = (s) => PDFString.of(s);
            doc.catalog.set(PDFName.of('OpenAction'), ref({ S: 'JavaScript', JS: text(`app.launchURL("${there('script')}"); this.submitForm("${there('form')}")`) }));
            doc.catalog.set(PDFName.of('AA'), ref({ WC: { S: 'URI', URI: text(there('uri')) } }));
            const image = context.register(context.stream('', { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, BitsPerComponent: 8, ColorSpace: 'DeviceRGB', FFilter: 'DCTDecode', F: { FS: 'URL', F: text(there('picture')) } }));
            const page = doc.getPage(0);
            page.node.set(PDFName.of('Resources'), context.obj({ XObject: { Im1: image } }));
            page.node.set(PDFName.of('Annots'), context.obj([ref({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10], A: { S: 'Launch', F: text('/bin/touch') } })]));
        } }));
        assert.equal(pages.length, 1);
        assert.deepEqual(visits, []);
    } finally { site.close(); }
});

test('the process that opens the file reads pdf.js and nothing else, starts nothing, and knows no secret', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-'));
    const probe = path.join(tmp, 'probe.mjs');
    const secret = path.join(tmp, 'secret.txt');
    fs.writeFileSync(secret, 'nobody may read this');
    fs.writeFileSync(probe, `import fs from 'node:fs'; import path from 'node:path'; import { spawnSync } from 'node:child_process'; import { Worker } from 'node:worker_threads';
        const can = (f) => { try { f(); return 'yes'; } catch (e) { return e.code; } };
        const home = process.argv[2];
        console.error(JSON.stringify({ own: can(() => fs.readFileSync(path.join(home, 'package.json'))), secret: can(() => fs.readFileSync(${JSON.stringify(secret)})),
            passwd: can(() => fs.readFileSync('/etc/passwd')), write: can(() => fs.writeFileSync(${JSON.stringify(path.join(tmp, 'new'))}, 'x')), program: can(() => spawnSync('true')),
            thread: can(() => new Worker('1', { eval: true })), env: Object.keys(process.env).filter((k) => /TOKEN|SECRET|KEY|PASS|DB_/.test(k)) }));
        process.exit(4);`);
    process.env.SOME_TOKEN = 'made up';
    try {
        const said = await pdfPages(await made([RED]), { worker: probe }).catch((err) => err.message);
        const got = JSON.parse(said.slice(said.indexOf('{"own"'), said.lastIndexOf('}') + 1));
        const no = 'ERR_ACCESS_DENIED';
        assert.deepEqual(got, { own: 'yes', secret: no, passwd: no, write: no, program: no, thread: no, env: [] });
    } finally {
        delete process.env.SOME_TOKEN;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('a file that never comes to an end is given up, and its process is ended', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-'));
    const forever = path.join(tmp, 'forever.mjs');
    fs.writeFileSync(forever, 'setInterval(() => {}, 1000);');
    try { await fails(await made([RED]), 'too_slow', { worker: forever, timeoutMs: 700 }); } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('one file at a time: a second one is asked to come back', async () => {
    const pdf = await made([RED]);
    const first = pdfPages(pdf);
    await fails(pdf, 'busy');
    assert.equal((await first).pages.length, 1);
    assert.equal((await pdfPages(pdf)).pages.length, 1, 'free again');
    await fails(pdf, 'too_slow', { timeoutMs: 1 });
    assert.equal((await pdfPages(pdf)).pages.length, 1, 'also after one that failed');
});
