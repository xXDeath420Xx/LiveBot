/**
 * The pages of a PDF as pictures (birthday cards: dashboard/server.js import-card).
 *
 * The file comes from a stranger, so nothing of ours opens it. pdf.js does, in a process of its own (core/pdf-pages-worker.mjs) that may
 * read the folder of pdf.js and nothing else, starts no other program, knows none of our secrets, and is ended when it takes too long.
 * pdf.js runs no script that a PDF brings along and loads nothing that a PDF names.
 *
 *   pdfPages(buffer) → { pages: [JPEG Buffer, ...], total }     throws PdfError, whose code says why
 *       not_pdf · too_large · password · unreadable · too_slow · busy (one file at a time)
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const PDF_LIMITS = Object.freeze({ maxBytes: 50 * 1024 * 1024, maxPages: 60, longSide: 1600, timeoutMs: 60_000, memoryMb: 768 });
const WORKER = fileURLToPath(new URL('./pdf-pages-worker.mjs', import.meta.url));
const PDFJS = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));

export class PdfError extends Error {
    constructor(code, detail = '') { super(detail || code); this.code = code; }
}

/** What the worker wrote: the number of pages, then each picture with its length in front. A page it could not draw is left out. */
function read(out) {
    const total = out.readUInt32BE(0);
    const pages = [];
    for (let at = 4; at < out.length;) {
        const length = out.readUInt32BE(at);
        if (length) pages.push(out.subarray(at + 4, at + 4 + length));
        at += 4 + length;
    }
    return { pages, total };
}

function draw(pdf, { worker, maxPages, longSide, timeoutMs, memoryMb }) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--permission', '--allow-addons', `--allow-fs-read=${PDFJS}`, `--max-old-space-size=${memoryMb}`,
            worker, PDFJS, String(maxPages), String(longSide)], { stdio: ['pipe', 'pipe', 'pipe'], env: {}, cwd: PDFJS });
        const out = [];
        let said = '', late = false;
        const limit = setTimeout(() => { late = true; child.kill('SIGKILL'); }, timeoutMs);
        child.stdout.on('data', (chunk) => out.push(chunk));
        child.stderr.on('data', (chunk) => { said = (said + chunk).slice(-500); });
        child.stdin.on('error', () => { /* it ended before it had read everything; its end says why */ });
        child.on('error', (err) => { said = err.message; });
        child.on('close', (code) => {
            clearTimeout(limit);
            if (late) return reject(new PdfError('too_slow'));
            if (code === 3) return reject(new PdfError('password'));
            if (code !== 0) return reject(new PdfError('unreadable', said.trim()));
            const done = read(Buffer.concat(out));
            return done.pages.length ? resolve(done) : reject(new PdfError('unreadable', 'no page could be drawn'));
        });
        child.stdin.end(pdf);
    });
}

let busy = false;
export async function pdfPages(pdf, options = {}) {
    const how = { worker: WORKER, ...PDF_LIMITS, ...options };
    if (!Buffer.isBuffer(pdf) || pdf.subarray(0, 1024).indexOf('%PDF-') < 0) throw new PdfError('not_pdf');
    if (pdf.length > how.maxBytes) throw new PdfError('too_large');
    if (busy) throw new PdfError('busy');
    busy = true;
    try { return await draw(pdf, how); } finally { busy = false; }
}
