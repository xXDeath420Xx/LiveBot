/*
 * The fonts the pictures are taken with. The server has no emoji font, so emoji came out as boxes. fonts/ holds a free one with
 * the emoji Discord draws (Twemoji Mozilla, COLR; licences next to it). Only this script's Chrome knows it: fontconfig reads the
 * file named by FONTCONFIG_FILE, which takes in the system's own settings and adds a folder with the font.
 */
import fs from 'node:fs';
import path from 'node:path';

export const FONT = path.join(import.meta.dirname, 'fonts/TwemojiMozilla-0.7.0.ttf');

/**
 * A copy of the font in which Chrome finds the keycaps (1️⃣, #️⃣). The font has them as digit + U+FE0F + U+20E3, but Chrome takes the
 * U+FE0F out before it puts characters together, so they stayed empty. In the copy they are digit + U+20E3.
 * What is replaced is the end of a ligature in the font: how many glyphs it has, then the ones after the first
 * (0xbc is this font's glyph for U+FE0F, 0x14 the one for U+20E3).
 */
export function withKeycaps(font) {
    const three = Buffer.from('000300bc0014', 'hex'), two = Buffer.from('000200140000', 'hex');
    const copy = Buffer.from(font);
    for (let at = copy.indexOf(three); at >= 0; at = copy.indexOf(three, at)) two.copy(copy, at);
    return copy;
}

/** Put the font and a fontconfig file into `dir`; → the environment to start Chrome with. */
export function fontEnvironment(dir, env = process.env) {
    const fonts = path.join(dir, 'fonts'), file = path.join(dir, 'fonts.conf');
    const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    fs.mkdirSync(fonts, { recursive: true });
    fs.writeFileSync(path.join(fonts, path.basename(FONT)), withKeycaps(fs.readFileSync(FONT)));
    fs.writeFileSync(file, `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
  <dir>${xml(fonts)}</dir>
  <cachedir>${xml(path.join(dir, 'font-cache'))}</cachedir>
</fontconfig>
`);
    return { ...env, FONTCONFIG_FILE: file };
}

export default { FONT, withKeycaps, fontEnvironment };
