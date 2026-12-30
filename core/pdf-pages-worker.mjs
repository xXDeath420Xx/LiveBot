/**
 * Runs in a process of its own; core/pdf-pages.js starts it and says why. A PDF comes in on stdin. On stdout go the number of its pages
 * and then each page as a JPEG, all as 4 bytes of length (or number) followed by the picture; length 0 is a page that could not be drawn.
 * Ends with 3 when the PDF wants a password, and with 4 when it cannot be read.
 *
 *   node core/pdf-pages-worker.mjs <folder of pdfjs-dist> <most pages> <long side in pixels>
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [home, maxPages, longSide] = process.argv.slice(2);
const { getDocument } = await import(pathToFileURL(path.join(home, 'legacy', 'build', 'pdf.mjs')).href);
const folder = (name) => path.join(home, name) + path.sep;
const say = (n, bytes = Buffer.alloc(0)) => { const head = Buffer.alloc(4); head.writeUInt32BE(n); process.stdout.write(Buffer.concat([head, bytes])); };

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
try {
    const pdf = await getDocument({
        data: new Uint8Array(Buffer.concat(chunks)), verbosity: 0,
        isEvalSupported: false, enableXfa: false, useSystemFonts: false, useWorkerFetch: false, maxImageSize: 40_000_000,
        cMapUrl: folder('cmaps'), cMapPacked: true, standardFontDataUrl: folder('standard_fonts'), wasmUrl: folder('wasm'), iccUrl: folder('iccs'),
    }).promise;
    say(pdf.numPages);
    for (let n = 1; n <= Math.min(pdf.numPages, Number(maxPages)); n++) {
        try {
            const page = await pdf.getPage(n);
            const { width, height } = page.getViewport({ scale: 1 });
            const viewport = page.getViewport({ scale: Math.min(4, Number(longSide) / Math.max(width, height)) });
            const { canvas, context } = pdf.canvasFactory.create(Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height)));
            await page.render({ canvasContext: context, viewport, background: '#ffffff' }).promise;
            const picture = canvas.toBuffer('image/jpeg', 88);
            say(picture.length, picture);
            page.cleanup();
        } catch { say(0); }
    }
} catch (err) {
    console.error(err?.name, err?.message);
    process.exitCode = err?.name === 'PasswordException' ? 3 : 4;
}
