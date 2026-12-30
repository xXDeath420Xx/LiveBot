/*
 * The guide pictures are taken with an emoji font of their own (scripts/site-shots/fonts.mjs): the server has none, and emoji came
 * out as boxes. The font has every emoji the scenes use, and only the script's Chrome is told about it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FONT, withKeycaps, fontEnvironment } from '../scripts/site-shots/fonts.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const SHOTS = path.join(ROOT, 'scripts/site-shots');

/** The characters a TrueType font has a glyph for (its cmap table, formats 4 and 12). */
function characters(b) {
    const out = new Set();
    let cmap = 0;
    for (let i = 0; i < b.readUInt16BE(4); i++) if (b.toString('latin1', 12 + i * 16, 16 + i * 16) === 'cmap') cmap = b.readUInt32BE(12 + i * 16 + 8);
    for (let i = 0; i < b.readUInt16BE(cmap + 2); i++) {
        const t = cmap + b.readUInt32BE(cmap + 4 + i * 8 + 4), format = b.readUInt16BE(t);
        if (format === 12) for (let g = 0; g < b.readUInt32BE(t + 12); g++) for (let c = b.readUInt32BE(t + 16 + g * 12); c <= b.readUInt32BE(t + 20 + g * 12); c++) out.add(c);
        if (format === 4) {
            const n = b.readUInt16BE(t + 6) / 2;
            for (let s = 0; s < n; s++) for (let c = b.readUInt16BE(t + 16 + n * 2 + s * 2); c <= b.readUInt16BE(t + 14 + s * 2) && c < 0xffff; c++) out.add(c);
        }
    }
    return out;
}

test('the font has every emoji the scenes use', () => {
    const has = characters(fs.readFileSync(FONT));
    assert.ok(has.size > 1300, `${has.size} characters`);
    const files = fs.readdirSync(SHOTS, { recursive: true }).filter((f) => /\.mjs$/.test(f));
    const used = new Set(files.flatMap((f) => [...fs.readFileSync(path.join(SHOTS, f), 'utf8').matchAll(/\p{Emoji_Presentation}|\p{Extended_Pictographic}\u{FE0F}/gu)].map((m) => m[0].codePointAt(0))));
    assert.ok(used.size > 30, `${used.size} emoji in the scenes`);
    assert.deepEqual([...used].filter((c) => !has.has(c)).map((c) => String.fromCodePoint(c)), []);
});

test('the twelve keycaps, and nothing else, are changed in the copy for Chrome', () => {
    const font = fs.readFileSync(FONT), copy = withKeycaps(font);
    assert.equal(copy.length, font.length);
    const at = [];
    for (let i = 0; i < font.length; i++) if (font[i] !== copy[i] && i - (at.at(-1) ?? -9) > 5) at.push(i);
    assert.equal(at.length, 12, '0 to 9, # and *');
    for (const i of at) assert.equal(copy.toString('hex', i - 1, i + 5), '000200140000');
});

test('Chrome gets the system\'s fonts and this one; nothing is installed on the server', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fonts-'));
    const env = fontEnvironment(dir, { PATH: '/bin' });
    assert.deepEqual(env, { PATH: '/bin', FONTCONFIG_FILE: path.join(dir, 'fonts.conf') });
    const conf = fs.readFileSync(env.FONTCONFIG_FILE, 'utf8');
    assert.ok(conf.includes('/etc/fonts/fonts.conf</include>') && conf.includes(`<dir>${path.join(dir, 'fonts')}</dir>`) && conf.includes(`<cachedir>${dir}`));
    assert.deepEqual(fs.readdirSync(path.join(dir, 'fonts')), [path.basename(FONT)]);
    fs.rmSync(dir, { recursive: true });
    assert.match(fs.readFileSync(path.join(SHOTS, 'run.mjs'), 'utf8'), /env: fontEnvironment\(tmp\)/);
});

test('in the message preview the number beside a reaction is an element of its own, so there is a gap after a plain emoji', async () => {
    const { parseHTML } = await import('linkedom');
    const { window, document } = parseHTML('<!doctype html><html><body><div id="t"></div></body></html>');
    new Function('window', 'document', fs.readFileSync(path.join(ROOT, 'dashboard/public/js/cf-msgpreview.js'), 'utf8'))(window, document);
    const target = document.getElementById('t');
    window.CFMsgPreview.render(target, { content: 'Hello', reactions: [{ emoji: '🎉', count: 24 }, { emoji: '👍' }] });
    assert.deepEqual([...target.querySelectorAll('.cf-dc-react > span')].map((n) => n.textContent), ['24', '1']);
});
