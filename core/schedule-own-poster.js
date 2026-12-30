/*
 * The Twitch schedule on a streamer's own poster (layout 'own_poster').
 *
 * The poster stays the streamer's picture. What is kept with the sync (twitch_schedule_sync_config.own_poster) is a description of it:
 * the poster without its times and games ("plate"), where they go on each day, and the games' logos by Twitch category. The bot only
 * writes the times and puts the logos in. scripts/schedule-own-poster.mjs checks a description and stores it with its pictures.
 *
 *   {
 *     "plate": "<picture>",
 *     "days": { "Monday": { "time": [x, y, width, height], "line": 478, "game": [x, y, width, height], "logo": 450 }, … },
 *     "extra": { "Sunday": { "plate": "<the poster with a row more>", "time": …, "line": …, "game": … } },   a day the poster has no row for
 *     "logos": [ { "category": "33214", "picture": "<picture>", "shift": [-34, 0] } ],
 *     "times": { "size": 34, "colors": ["#244DAB", "#B87AD9"], "weight": 0.03, "spacing": 0.03, "off": "#8A6BE0" },
 *     "games": { "size": 84, "color": "#FFFFFF" }
 *   }
 *
 * "time" is the room under the day's name, "line" where the letters of a single time stand, "logo" the height of a logo's middle when it
 * is not the middle of "game". Weight and spacing are parts of the letters' size. A picture is the link of an upload of the
 * same server (/uploads/schedule_<server>_…); it is read from the disk, never fetched. Letters: Gloock (assets/fonts, OFL).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serverImageName, UPLOAD_DIR } from './server-image-uploads.js';
import { toPlain } from '../utils/channel-name-style.js';
import { formatTimeInZone } from '../utils/guild-timezone.js';

let Canvas = null;
try {
    Canvas = await import('canvas');
    (Canvas.registerFont ?? Canvas.default.registerFont)(path.join(path.dirname(fileURLToPath(import.meta.url)), '../assets/fonts/Gloock-Regular.ttf'), { family: 'Gloock' });
} catch { /* without it the layout says no, and the schedule is posted as another card */ }

export const OWN_POSTER = 'own_poster';
export const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const COLOR = /^#[0-9a-f]{6}$/i;
const MAX_SIDE = 4096;
const between = (v, low, high, otherwise) => (Number.isFinite(v) && v >= low && v <= high ? v : otherwise);
const box = (v) => (Array.isArray(v) && v.length === 4 && v.every((n) => Number.isFinite(n) && n >= 0 && n <= MAX_SIDE) && v[2] >= 10 && v[3] >= 10 ? v : null);

/** The layout whose backdrop a sync needs: when an own poster cannot be drawn, the card with day rows is posted, on the backdrop it had. */
export const artLayout = (layout) => (layout === OWN_POSTER ? 'rows' : layout);

/**
 * A stored description, checked: { poster, problem }. poster is null when there is none or something in it is wrong; problem says what.
 * picture(link) decides which links may stand in it (the default: uploads of this server).
 */
export function readOwnPoster(raw, guildId, { picture = (link) => new RegExp(`^schedule_${guildId}_`).test(serverImageName(link) ?? '') } = {}) {
    const no = (problem) => ({ poster: null, problem });
    if (!raw) return no('there is no description');
    let d = raw;
    if (typeof raw === 'string') { try { d = JSON.parse(raw); } catch { return no('the description cannot be read'); } }
    if (!d || typeof d !== 'object' || Array.isArray(d)) return no('the description cannot be read');
    const place = (at) => {
        const time = box(at?.time), game = box(at?.game);
        return time && game ? { time, game, line: between(at.line, time[1], time[1] + time[3], Math.round(time[1] + time[3] * 0.6)), logo: between(at.logo, game[1], game[1] + game[3], game[1] + game[3] / 2) } : null;
    };
    if (!picture(d.plate)) return no('its picture without times is missing');
    const days = {}, extra = {};
    for (const [day, at] of Object.entries(d.days ?? {})) {
        if (!DAYS.includes(day)) return no(`"${day}" is not a day of the week`);
        if (!(days[day] = place(at))) return no(`the places of ${day} are missing`);
    }
    if (!Object.keys(days).length) return no('it has no days');
    for (const [day, at] of Object.entries(d.extra ?? {})) {
        if (!DAYS.includes(day) || days[day]) return no(`"${day}" cannot be an extra day`);
        if (!place(at) || !picture(at.plate)) return no(`the picture or the places of ${day} are missing`);
        extra[day] = { ...place(at), plate: at.plate };
    }
    if (Object.keys(extra).length > 1) return no('only one day can be extra');
    const logos = new Map();
    for (const logo of Array.isArray(d.logos) ? d.logos : []) {
        if (!/^\d{1,20}$/.test(String(logo?.category ?? '')) || !picture(logo.picture)) return no('a logo has no category or no picture');
        logos.set(String(logo.category), { picture: logo.picture, shift: Array.isArray(logo.shift) ? [between(logo.shift[0], -MAX_SIDE, MAX_SIDE, 0), between(logo.shift[1], -MAX_SIDE, MAX_SIDE, 0)] : [0, 0] });
    }
    const colors = (Array.isArray(d.times?.colors) ? d.times.colors : []).filter((c) => COLOR.test(c));
    return {
        problem: null,
        poster: {
            plate: d.plate, days, extra, logos,
            times: { size: between(d.times?.size, 8, 200, 34), colors: colors.length ? colors : ['#FFFFFF'], weight: between(d.times?.weight, 0, 0.2, 0), spacing: between(d.times?.spacing, 0, 0.5, 0), off: COLOR.test(d.times?.off) ? d.times.off : (colors[0] ?? '#FFFFFF') },
            games: { size: between(d.games?.size, 10, 300, 84), color: COLOR.test(d.games?.color) ? d.games.color : '#FFFFFF' },
        },
    };
}

/** The layouts a schedule can have: its own poster only where there is a description of one. */
export const layoutsOf = (row, layouts) => (readOwnPoster(row?.own_poster, row?.guild_id).poster ? [...layouts, OWN_POSTER] : layouts);

/** "10:00 PM" → "10PM", "12:30 AM" → "12:30AM". */
export const shortTime = (time) => String(time ?? '').replace(':00', '').replace(/\s/g, '');

/** The streams of one week by weekday, as drawOwnPoster takes them. Each game is named as Twitch names it; without one, the stream's title. */
export function ownPosterWeek(segments, cancelled, tz, zone) {
    const week = new Map(), seen = new Set();
    const all = [...segments.map((s) => [s, false]), ...cancelled.map((s) => [s, true])].sort(([a], [b]) => new Date(a.start_time) - new Date(b.start_time));
    for (const [s, off] of all) {
        const at = (when) => shortTime(formatTimeInZone(new Date(when), tz, { hour: 'numeric', minute: '2-digit' }));
        const day = formatTimeInZone(new Date(s.start_time), tz, { weekday: 'long' });
        const stream = { from: at(s.start_time), to: s.end_time ? at(s.end_time) : null, zone, cancelled: off, category: s.category?.id ? String(s.category.id) : null, name: toPlain(s.category?.name || s.title || '').replace(/\s+/g, ' ').trim() };
        const key = JSON.stringify([day, stream]);   // Twitch can hand back the same slot twice
        if (seen.has(key)) continue;
        seen.add(key);
        week.set(day, [...(week.get(day) ?? []), stream]);
    }
    return week;
}

// ── drawing ────────────────────────────────────────────────────────────────

const faceOf = (size) => `${size}px Gloock`;

/** How far one letter of a time is from the next. The font's 1 stands so close to a figure after it that 11 looks like one sign. */
const stepOf = (ctx, c, size, spacing) => ctx.measureText(c).width + spacing + (c === '1' ? size * 0.05 : 0);
const wordWidth = (ctx, text, size, spacing) => [...text].reduce((sum, c) => sum + stepOf(ctx, c, size, spacing), -spacing);

/** A time as pieces to draw: from, a hairline, to and the time zone. */
function measureTime(ctx, { from, to, zone }, size, spacing) {
    ctx.font = faceOf(size);
    const w = (text) => (text ? wordWidth(ctx, text, size, spacing) : 0);
    const dash = to ? size * 0.27 : 0, gap = to ? size * 0.05 + spacing : 0, room = zone ? size * 0.2 + spacing : 0;
    const parts = [w(from), w(to), w(zone)];
    return { parts, dash, gap, room, width: parts[0] + dash + 2 * gap + parts[1] + room + parts[2] };
}

/** Everything of one day's left side; the letters are drawn at one size for the whole day. */
function drawTimes(ctx, place, streams, look) {
    const [x, y, w, h] = place.time;
    const lines = streams.length;
    let size = look.size, spread = look.spacing;
    const widest = () => Math.max(...streams.map((s) => measureTime(ctx, s, size, size * spread).width));
    const step = () => size * 1.02;
    if (widest() > w) spread = Math.min(spread, 0.012);   // a long time closes up before it gets smaller
    // One line may be as high as it is on the poster; several share the room.
    while (size > 8 && (widest() > w || (lines > 1 && step() * lines > h))) size -= 0.5;
    const cap = size * 0.7, spacing = size * spread;
    const first = lines === 1 ? place.line : y + (h - (step() * (lines - 1) + cap)) / 2 + cap;
    streams.forEach((stream, i) => {
        const m = measureTime(ctx, stream, size, spacing);
        const left = x + (w - m.width) / 2, base = Math.round(first + i * step());
        const paint = ctx.createLinearGradient(left, 0, left + m.width, 0);
        look.colors.forEach((c, n) => paint.addColorStop(look.colors.length === 1 ? 0 : n / (look.colors.length - 1), c));
        ctx.save();
        ctx.font = faceOf(size); ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; ctx.lineJoin = 'round';
        ctx.fillStyle = paint; ctx.strokeStyle = paint; ctx.lineWidth = size * look.weight;
        if (stream.cancelled) ctx.globalAlpha = 0.7;
        const write = (text, from) => {
            let at = from;
            for (const c of text) {
                ctx.fillText(c, at, base);
                if (look.weight) ctx.strokeText(c, at, base);
                at += stepOf(ctx, c, size, spacing);
            }
        };
        let at = left;
        write(stream.from, at); at += m.parts[0];
        if (stream.to) {
            ctx.fillRect(at + m.gap, base - cap * 0.4, m.dash, Math.max(1, size * 0.03));
            at += m.dash + 2 * m.gap; write(stream.to, at); at += m.parts[1];
        }
        if (stream.zone) write(stream.zone, at + m.room);
        ctx.restore();
        if (stream.cancelled) crossOut(ctx, left - 3, base - cap * 0.48, m.width + 6, Math.max(2, size * 0.075));
    });
}

function crossOut(ctx, x, y, width, thick) {
    ctx.save();
    ctx.fillStyle = '#FFFFFF'; ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 4;
    ctx.fillRect(x, y - thick / 2, width, thick);
    ctx.restore();
}

/** The size and lines at which a name fills its place best. A word is never broken and never made narrower. */
function fitName(ctx, name, w, h, max) {
    const words = name.split(/\s+/);
    const wrap = (room) => {
        const lines = [];
        for (const word of words) {
            const longer = lines.length ? `${lines.at(-1)} ${word}` : word;
            if (lines.length && ctx.measureText(longer).width <= room) lines[lines.length - 1] = longer;
            else lines.push(word);
        }
        return lines;
    };
    for (let size = max; size >= 12; size -= 2) {
        ctx.font = faceOf(size);
        let lines = wrap(w);
        if (lines.length * size * 1.04 <= h && lines.every((l) => ctx.measureText(l).width <= w)) {
            // As many lines, but about as long as each other.
            for (let room = w; room > w / 3; room -= 10) { const even = wrap(room); if (even.length > lines.length) break; lines = even; }
            return { size, lines };
        }
    }
    return null;
}

/** One day's games side by side: a logo where there is one, the name where there is none. */
function drawGames(ctx, place, games, poster, pictures) {
    const [x, y, w, h] = place.game;
    const gap = games.length > 1 ? 24 : 0, each = (w - gap * (games.length - 1)) / games.length;
    games.forEach((game, i) => {
        const left = x + i * (each + gap), logo = poster.logos.get(String(game.category ?? ''));
        const picture = logo && pictures.get(logo.picture);
        ctx.save();
        if (game.cancelled) ctx.globalAlpha = 0.35;
        let line;
        if (picture) {
            // The place is measured for letters; a logo's soft shadow may go past it.
            const scale = Math.min(1, each / picture.width, (h * 1.5) / picture.height);
            const pw = picture.width * scale, ph = picture.height * scale;
            const [dx, dy] = games.length > 1 ? [0, 0] : logo.shift;
            const px = Math.round(left + (each - pw) / 2 + dx), py = Math.round((games.length > 1 ? y + h / 2 : place.logo) - ph / 2 + dy);
            ctx.drawImage(picture, px, py, Math.round(pw), Math.round(ph));
            line = [px + pw * 0.03, py + ph * 0.56, pw * 0.94];
        } else {
            const fit = fitName(ctx, game.name, each, h, poster.games.size);
            if (!fit) { ctx.restore(); return; }
            ctx.font = faceOf(fit.size); ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
            ctx.fillStyle = poster.games.color; ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = 10; ctx.shadowOffsetY = 3;
            const wide = Math.max(...fit.lines.map((l) => ctx.measureText(l).width));
            const step = fit.size * 1.04, first = y + (h - (step * (fit.lines.length - 1) + fit.size * 0.7)) / 2 + fit.size * 0.7;
            fit.lines.forEach((l, n) => ctx.fillText(l, left + each / 2, Math.round(first + n * step)));
            line = [left + (each - wide) / 2 - 8, y + h / 2, wide + 16];
        }
        ctx.restore();
        if (game.cancelled) crossOut(ctx, ...line, 4);
    });
}

const fromDisk = (link, dir) => fs.promises.readFile(path.join(dir, serverImageName(link)));

/**
 * The poster of one week as PNG, or null when it cannot be drawn.
 * week: Map of weekday → [{ from, to, zone, cancelled, category, name }] in order of time ("to" can be missing).
 */
export async function drawOwnPoster(poster, week, { dir = UPLOAD_DIR, read = (link) => fromDisk(link, dir) } = {}) {
    if (!Canvas || !poster) return null;
    const { createCanvas, loadImage } = Canvas;
    // A stream on a day the poster has no place for would be missing on it: then it is another card's turn.
    const places = { ...poster.days };
    let plate = poster.plate;
    for (const day of week.keys()) {
        if (places[day]) continue;
        if (!poster.extra[day]) return null;
        places[day] = poster.extra[day]; plate = poster.extra[day].plate;
    }
    const base = await loadImage(await read(plate));
    if (!base.width || base.width > MAX_SIDE || base.height > MAX_SIDE) return null;
    const pictures = new Map();
    for (const streams of week.values()) for (const s of streams) {
        const logo = poster.logos.get(String(s.category ?? ''));
        if (logo && !pictures.has(logo.picture)) pictures.set(logo.picture, await loadImage(await read(logo.picture)));
    }
    const canvas = createCanvas(base.width, base.height), ctx = canvas.getContext('2d');
    ctx.drawImage(base, 0, 0);
    for (const [day, place] of Object.entries(places)) {
        const streams = week.get(day) ?? [];
        if (!streams.length) {
            ctx.save();
            ctx.font = faceOf(poster.times.size * 0.82); ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
            ctx.fillStyle = poster.times.off; ctx.globalAlpha = 0.6;
            ctx.fillText('OFF', place.time[0] + place.time[2] / 2, place.line);
            ctx.restore();
            continue;
        }
        drawTimes(ctx, place, streams, poster.times);
        // A game is shown once; it is crossed out when all its streams that day are.
        const games = new Map();
        for (const s of streams) {
            if (!s.name && !s.category) continue;
            const key = s.category || s.name, seen = games.get(key);
            if (seen) seen.cancelled &&= !!s.cancelled;
            else games.set(key, { category: s.category, name: s.name || '', cancelled: !!s.cancelled });
        }
        if (games.size) drawGames(ctx, place, [...games.values()], poster, pictures);
    }
    return canvas.toBuffer('image/png');
}

export default { OWN_POSTER, readOwnPoster, ownPosterWeek, drawOwnPoster, shortTime, artLayout, layoutsOf };
