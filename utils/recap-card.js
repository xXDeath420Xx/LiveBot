/**
 * Draws a server's year as one picture (core/year-recap.js picks the facts): tiles with one number each, below them lists with a bar
 * behind every row. It grows with what there is: two facts or ten, it never has an empty corner.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Canvas from 'canvas';
import { fitLightness, parseHex, toHex } from '../core/accent-tint.js';

const EMOJI = 'NotoEmoji';
try {
    Canvas.registerFont(path.join(path.dirname(fileURLToPath(import.meta.url)), '../assets/fonts/NotoEmoji-Regular.ttf'), { family: EMOJI });
} catch { /* emoji fall back to the system's fonts */ }

const FONT = `Lato, "DejaVu Sans", ${EMOJI}`;
const WIDTH = 1200, PAD = 56, GAP = 20, HEAD = 212, TILE = 156, ROW = 46;
const BACK = '#14151b';

function box(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

/** Letters somebody dressed up become plain ones, and marks that turn or hide text are dropped. */
const clean = (text) => String(text ?? '').normalize('NFKC').replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu, (c) => (c === '\u200d' ? c : '')).replace(/\s+/g, ' ').trim();

function write(ctx, text, x, y, { size, weight = '', colour = '#ffffff', max = Infinity, align = 'left', shrink = 0 }) {
    let shown = clean(text), px = size;
    ctx.font = `${weight} ${px}px ${FONT}`;
    while (shrink && px > shrink && ctx.measureText(shown).width > max) ctx.font = `${weight} ${--px}px ${FONT}`;
    if (ctx.measureText(shown).width > max) {
        const chars = [...shown];
        while (chars.length > 1 && ctx.measureText(`${chars.join('')}…`).width > max) chars.pop();
        shown = `${chars.join('').trimEnd()}…`;
    }
    ctx.fillStyle = colour;
    ctx.textAlign = align;
    ctx.fillText(shown, x, y);
    ctx.textAlign = 'left';
    return ctx.measureText(shown).width;
}

const image = async (buffer) => (buffer ? Canvas.loadImage(buffer).catch(() => null) : null);

/** Tiles per line: at most three, four only when that saves a line with one tile in it. */
export function tileRows(n) {
    if (n <= 3) return n ? [n] : [];
    if (n === 4) return [2, 2];
    if (n === 7) return [3, 4];
    return [3, ...tileRows(n - 3)];
}

/**
 * @param {object} p
 * @param {string} p.name  @param {number} p.year  @param {string} p.title
 * @param {string} p.accent  the server's colour, any hex
 * @param {Buffer|null} [p.icon]
 * @param {{ value: string, label: string, sub?: string }[]} p.tiles
 * @param {{ title: string, since?: string, rows: { text: string, n?: number, emoji?: string, picture?: Buffer|null, emojiId?: string }[] }[]} p.lists
 * @returns {Promise<Buffer>} PNG
 */
export async function renderRecapCard({ name, year, title, accent, icon = null, tiles = [], lists = [] }) {
    const colour = toHex(fitLightness(parseHex(accent) ?? parseHex('#5865F2'), [parseHex(BACK)], 4.5));
    const pictures = new Map(await Promise.all(lists.flatMap((l) => l.rows).filter((r) => r.picture).map(async (r) => [r, await image(r.picture)])));
    // One of the server's emoji that Discord no longer has cannot be shown.
    const shown = lists.map((l) => ({ ...l, rows: l.rows.filter((r) => !r.emojiId || pictures.get(r)) })).filter((l) => l.rows.length);
    const rows = tileRows(tiles.length);
    const listHeight = shown.length ? 74 + Math.max(...shown.map((l) => l.rows.length)) * ROW + 14 : 0;
    const height = HEAD + rows.length * (TILE + GAP) + (listHeight ? listHeight + GAP : 0) + PAD - GAP;

    const canvas = Canvas.createCanvas(WIDTH, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = BACK;
    ctx.fillRect(0, 0, WIDTH, height);
    const wash = ctx.createLinearGradient(0, 0, WIDTH, height);
    wash.addColorStop(0, `${colour}3d`);
    wash.addColorStop(0.6, `${colour}0a`);
    wash.addColorStop(1, `${colour}1f`);
    ctx.fillStyle = wash;
    ctx.fillRect(0, 0, WIDTH, height);

    // The server, and the year on the right.
    const side = 112, top = 50;
    const face = await image(icon);
    ctx.save();
    box(ctx, PAD, top, side, side, 28);
    ctx.clip();
    if (face) ctx.drawImage(face, PAD, top, side, side);
    else {
        ctx.fillStyle = `${colour}55`;
        ctx.fillRect(PAD, top, side, side);
        write(ctx, [...clean(name)][0]?.toUpperCase() ?? '', PAD + side / 2, top + 76, { size: 60, weight: 'bold', align: 'center' });
    }
    ctx.restore();
    const yearWidth = write(ctx, String(year), WIDTH - PAD, top + 92, { size: 108, weight: 'bold', colour, align: 'right' });
    const left = PAD + side + 30, room = WIDTH - PAD - yearWidth - 40 - left;
    write(ctx, name, left, top + 52, { size: 48, weight: 'bold', max: room, shrink: 34 });
    write(ctx, title, left, top + 96, { size: 28, colour: '#c3c7d3', max: room, shrink: 22 });

    let y = HEAD, next = 0;
    for (const count of rows) {
        const w = (WIDTH - 2 * PAD - (count - 1) * GAP) / count;
        for (let i = 0; i < count; i++) {
            const t = tiles[next++], x = PAD + i * (w + GAP), max = w - 52;
            ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
            box(ctx, x, y, w, TILE, 20);
            ctx.fill();
            const lower = t.sub ? 0 : 14;
            write(ctx, t.value, x + 26, y + 66 + lower, { size: 52, weight: 'bold', max, shrink: 30 });
            write(ctx, t.label, x + 26, y + 102 + lower, { size: 26, colour: '#c3c7d3', max, shrink: 20 });
            if (t.sub) write(ctx, t.sub, x + 26, y + 132, { size: 20, colour: '#9aa0b1', max, shrink: 15 });
        }
        y += TILE + GAP;
    }

    const w = (WIDTH - 2 * PAD - (shown.length - 1) * GAP) / (shown.length || 1);
    shown.forEach((list, i) => {
        const x = PAD + i * (w + GAP), inner = w - 40;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
        box(ctx, x, y, w, listHeight, 20);
        ctx.fill();
        const since = list.since ? write(ctx, list.since, x + w - 24, y + 44, { size: 18, colour: '#9aa0b1', align: 'right' }) : 0;
        write(ctx, list.title, x + 24, y + 44, { size: 25, weight: 'bold', max: w - 48 - since - 14, shrink: 18 });
        const most = Math.max(...list.rows.map((r) => r.n ?? 0));
        list.rows.forEach((row, j) => {
            const ry = y + 66 + j * ROW, middle = ry + 28;
            if (most) {
                ctx.fillStyle = `${colour}47`;
                box(ctx, x + 20, ry, Math.max(16, inner * (row.n / most)), ROW - 8, 8);
                ctx.fill();
            }
            const count = row.n ? write(ctx, Number(row.n).toLocaleString('en-US'), x + w - 32, middle - 2, { size: 21, weight: 'bold', align: 'right' }) : 0;
            let tx = x + 32;
            if (row.emoji) {
                ctx.font = `27px ${EMOJI}`;
                ctx.fillStyle = '#ffffff';
                ctx.fillText(row.emoji, tx, middle);
                return;
            }
            const own = pictures.get(row);
            if (own) {
                const fit = 30 / Math.max(own.width, own.height);
                ctx.drawImage(own, tx + (30 - own.width * fit) / 2, ry + 4 + (30 - own.height * fit) / 2, own.width * fit, own.height * fit);
                tx += 42;
            } else if (!row.n) {
                write(ctx, String(j + 1), tx, middle - 1, { size: 21, weight: 'bold', colour });
                tx += 32;
            }
            write(ctx, row.text, tx, middle - 1, { size: 22, max: x + w - 32 - count - 14 - tx });
        });
    });
    return canvas.toBuffer('image/png');
}
