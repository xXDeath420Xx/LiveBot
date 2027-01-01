/*
 * A time on a page is a <time> with the exact moment: "29 Dec, 17:54 UTC" as the server writes it, the reader's own time once
 * /js/cf-time.js has run (cfTime, dashboard/services/time-tag.js). The Tickets page showed an open ticket in UTC without saying so
 * and a closed one in the reader's time, in another notation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cfTime } from '../dashboard/services/time-tag.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';

process.env.TZ = 'America/New_York';   // where the reader is
const ROOT = path.join(import.meta.dirname, '..');
const VIEWS = path.join(ROOT, 'dashboard/views');
const YEAR = new Date().getUTCFullYear();
// For five hours after midnight UTC on 1 January the reader in New York is still in the old year, so "this year" is two
// different years at once and the year is shown for one of them, rightly. The two tests that count on one year wait.
const SPLIT_YEAR = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric' }).format(new Date())) !== YEAR;
const at = (month, day, h = 17, m = 54, s = 12, year = YEAR) => new Date(Date.UTC(year, month - 1, day, h, m, s));

test('cfTime: the exact moment, readable without a script, and it says which zone', { skip: SPLIT_YEAR && 'the year is changing' }, () => {
    const d = at(6, 29);
    assert.equal(cfTime(d), `<time datetime="${d.toISOString()}" data-cf-time>29 Jun, 17:54 UTC</time>`);
    assert.equal(cfTime(d.toISOString(), { seconds: true }), `<time datetime="${d.toISOString()}" data-cf-time="seconds">29 Jun, 17:54:12 UTC</time>`);
    assert.equal(cfTime(d.getTime(), { day: true }), `<time datetime="${d.toISOString()}" data-cf-time="day">29 Jun ${YEAR}</time>`);
    assert.match(cfTime(at(6, 29, 9, 5, 0, 2025), { weekday: true }), /data-cf-time="weekday">Sun 29 Jun 2025, 09:05 UTC</, 'the year when it is not this one');
    // A zone somebody chose stays, so the script leaves it alone; one that does not exist is UTC, not an error page.
    assert.equal(cfTime(d, { zone: 'America/New_York' }), `<time datetime="${d.toISOString()}">29 Jun, 13:54 EDT</time>`);
    assert.match(cfTime(d, { zone: 'Mars/Base' }), />29 Jun, 17:54 UTC</);
    for (const nothing of [null, undefined, '', 'nonsense', NaN]) assert.equal(cfTime(nothing), '–');
    assert.equal(cfTime(null, { none: 'Never <b>' }), 'Never &lt;b&gt;');
    assert.deepEqual([cfTime.text(d), cfTime.text(null), cfTime.date('2026-02-01'), cfTime.date(null)], ['29 Jun, 17:54 UTC', '', '1 Feb 2026', '']);
});

test('the script: the reader\'s own time in the same form, with everything as the title; a chosen zone and a day stay right', { skip: SPLIT_YEAR && 'the year is changing' }, async () => {
    const { parseHTML } = await import('linkedom');
    const late = at(6, 30, 2, 0, 0);   // still the 29th in New York
    const { window, document } = parseHTML(`<!doctype html><html><head></head><body>${cfTime(at(6, 29))}${cfTime(late, { day: true })}${cfTime(at(6, 29), { zone: 'UTC' })}<time datetime="2026-02-01">1 Feb 2026</time></body></html>`);
    new Function('window', 'document', fs.readFileSync(path.join(ROOT, 'dashboard/public/js/cf-time.js'), 'utf8'))(window, document);
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    const shown = [...document.querySelectorAll('time')].map((t) => t.textContent.replace(/[\u202f\u00a0]/g, ' '));
    assert.match(shown[0], /^29 Jun, (?:13:54|1:54 pm)$/i);
    assert.deepEqual(shown.slice(1), [`29 Jun ${YEAR}`, '29 Jun, 17:54 UTC', '1 Feb 2026']);
    assert.match(document.querySelector('time').title, /29 June/);
    assert.match(window.CFTime.text(at(6, 29), 'weekday'), /^\w{3} 29 Jun, /);
    assert.deepEqual([window.CFTime.text(null), window.CFTime.text('nonsense')], ['', '']);
});

test('the engine puts the script into the head of a page that needs it, once', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'times-'));
    const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
    put('views/time.ejs', '<html><head><title>x</title></head><body><%- cfTime(at) %><%- include("part") %></body></html>');
    put('views/part.ejs', '<%- cfTime(at, { day: true }) %>');
    put('views/file.ejs', '<html><head></head><body><script src="/js/list.js"></script></body></html>');
    put('views/none.ejs', '<html><head></head><body><script src="/js/other.js"></script></body></html>');
    put('public/js/cf-time.js', '// CFTime'); put('public/js/list.js', 'x.textContent = CFTime.text(row.at);'); put('public/js/other.js', 'no();');
    const engine = createViewEngine({ viewsDir: path.join(dir, 'views'), publicDir: path.join(dir, 'public'), cache: true });
    const page = (name) => engine.renderFile(path.join(dir, 'views', `${name}.ejs`), { at: at(6, 29) });
    for (const name of ['time', 'file']) assert.equal(page(name).match(/<script src="\/js\/cf-time\.js\?v=[0-9a-f]{10}"><\/script>\n<\/head>/g)?.length, 1, name);
    assert.equal(page('time').split('<time ').length, 3, 'also in an include');
    assert.ok(!page('none').includes('cf-time.js'));
    fs.rmSync(dir, { recursive: true });
});

/** Not moments, or times that name their own zone. */
const ALLOWED = {
    'changelog-tailwind.ejs': 'names of months',
    'community-support-leaderboard.ejs': 'names of months',
    'feature-matrix-tailwind.ejs': 'the day the other bots were read',
    'partials/manage/_overview-activity.ejs': 'the days of a chart',
    'partials/manage/birthday.ejs': 'the value of a date field',
    'partials/manage/core.ejs': 'the clock of the server\'s own zone, which it names',
    'partials/manage/timecapsules.ejs': 'the value of a date field',
    'public-schedule.ejs': 'a schedule: its own script turns the times into the reader\'s zone and says so',
    'public-schedule-list.ejs': 'the same',
    'twitch-integrity-report.ejs': 'a report to print, in the zone chosen on it, which it names',
    'twitch-known-bots.ejs': 'the same',
};
const WRITES_A_DATE = [
    /\.to(?:LocaleDate|LocaleTime|UTC|Date|Time)String\s*\(/,
    /new Date\([^;]*?\)\s*\.\s*toLocaleString\s*\(/,
    /\.toLocaleString\([^;]*?(?:dateStyle|timeStyle|weekday|month|hour)\s*:/,
    /toISOString\(\)\s*\.\s*(?:slice|substring|split|replace)\(/,
    /Intl\.DateTimeFormat/,
];

test('no template writes a moment without cfTime', () => {
    const found = [], used = new Set();
    for (const f of fs.readdirSync(VIEWS, { recursive: true }).map((f) => f.replaceAll('\\', '/')).filter((f) => f.endsWith('.ejs'))) {
        const source = fs.readFileSync(path.join(VIEWS, f), 'utf8');
        for (const tag of source.matchAll(/<%(?![#%])([\s\S]*?)%>/g)) {
            for (const line of tag[1].split('\n')) {
                if (!WRITES_A_DATE.some((rx) => rx.test(line))) continue;
                if (ALLOWED[f]) used.add(f); else found.push(`${f}: ${line.trim().slice(0, 140)}`);
            }
        }
    }
    assert.deepEqual(found, [], 'use <%- cfTime(value) %> (dashboard/services/time-tag.js)');
    assert.deepEqual(Object.keys(ALLOWED).filter((f) => !used.has(f)), [], 'these need no exception any more');
});

test('the Tickets page: open, closed and Modmail are written the same way', () => {
    const page = fs.readFileSync(path.join(VIEWS, 'partials/manage/tickets.ejs'), 'utf8');
    assert.equal(page.match(/<%- cfTime\((?:t\.created_at|r\.submitted_at|m\.created_at)\) %>/g).length, 3);
    assert.match(page, /const when = \(s\) => CFTime\.text\(s\);/);
});
