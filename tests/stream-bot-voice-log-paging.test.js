import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStudioServices, STUDIO_LIMITS } from '../core/stream-bot/studio.js';
import { pageVoiceLog, voiceLogQuery, VOICE_LOG_PAGE_SIZES } from '../core/stream-bot/voice-log-page.js';

/*
 * The dashboard voice log a page at a time (2026-11-22), without a database:
 *   query     limit 25/50/100 (else 25), offset, outcome (known ones only), q, until; junk ignored
 *   paging    25 by default, offset past the end shows the last page, total / all / newestT
 *   filter    outcome and words in Heard, together; the count says "of all"
 *   live      on page 2 (offset > 0 with until) new lines do not move the rows and are counted in `newer`;
 *             the first page is always live; a filter's new lines only count when they match
 *   studio    the 200 lines Studio sends are paged; the cap and clear still work
 *   pages     the route pages with req.query; the dashboard sends limit/offset/outcome/q/until and has the controls
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = ['fired', 'below', 'noise', 'cooldown', 'disabled'];
// newest first, like studio.voiceLog(): line k has t = 1000 + k
const lines = (n, from = 1) => Array.from({ length: n }, (_, i) => { const k = from + n - 1 - i; return { id: `l${k}`, t: 1000 + k, outcome: OUT[k % OUT.length], heard: `line ${k}`, confidence: 0.5 }; });

test('query: page sizes 25/50/100, offsets, known outcomes only, q trimmed, until only when it is a time', () => {
    assert.deepEqual(VOICE_LOG_PAGE_SIZES, [25, 50, 100]);
    assert.deepEqual(voiceLogQuery({}), { limit: 25, offset: 0, outcome: '', q: '', until: null });
    assert.deepEqual(voiceLogQuery({ limit: '50', offset: '50', outcome: 'below', q: '  Scene   TWO ', until: '1234' }), { limit: 50, offset: 50, outcome: 'below', q: 'scene two', until: 1234 });
    assert.equal(voiceLogQuery({ limit: '1000' }).limit, 25);
    assert.equal(voiceLogQuery({ offset: '-5' }).offset, 0);
    assert.equal(voiceLogQuery({ offset: 'x' }).offset, 0);
    assert.equal(voiceLogQuery({ outcome: 'short' }).outcome, '', 'Studio-only outcomes never reach the server');
    assert.equal(voiceLogQuery({ outcome: ['fired'] }).outcome, '');
    assert.equal(voiceLogQuery({ q: 'x'.repeat(300) }).q.length, 100);
    assert.equal(voiceLogQuery({ q: ['a'] }).q, '');
    assert.equal(voiceLogQuery({ until: 'soon' }).until, null);
    assert.equal(voiceLogQuery({ until: '' }).until, null);
});

test('paging: 25 a page, the last page, an offset past the end, an empty log', () => {
    const all = lines(60);
    const p1 = pageVoiceLog(all, {});
    assert.equal(p1.entries.length, 25);
    assert.equal(p1.entries[0].id, 'l60');
    assert.deepEqual([p1.total, p1.all, p1.offset, p1.limit, p1.newer, p1.newestT, p1.until], [60, 60, 0, 25, 0, 1060, null]);
    const p3 = pageVoiceLog(all, { offset: '50', until: '1060' });
    assert.deepEqual(p3.entries.map((e) => e.id), ['l10', 'l9', 'l8', 'l7', 'l6', 'l5', 'l4', 'l3', 'l2', 'l1']);
    assert.equal(pageVoiceLog(all, { offset: '500', until: '1060' }).offset, 50, 'past the end: the last page');
    assert.equal(pageVoiceLog(all, { limit: '100' }).entries.length, 60);
    assert.equal(pageVoiceLog(all, { limit: '50', offset: '50', until: '1060' }).entries.length, 10);
    assert.deepEqual(pageVoiceLog([], { offset: '25' }), { entries: [], total: 0, all: 0, offset: 0, limit: 25, newer: 0, newestT: null, until: null });
});

test('filter: by outcome and by words in Heard, together', () => {
    const all = lines(100);
    const fired = pageVoiceLog(all, { outcome: 'fired' });
    assert.equal(fired.total, 20);
    assert.equal(fired.all, 100);
    assert.ok(fired.entries.every((e) => e.outcome === 'fired'));
    const q = pageVoiceLog(all, { q: 'LINE 7' });
    assert.deepEqual(q.entries.map((e) => e.heard), ['line 79', 'line 78', 'line 77', 'line 76', 'line 75', 'line 74', 'line 73', 'line 72', 'line 71', 'line 70', 'line 7']);
    assert.deepEqual(pageVoiceLog(all, { outcome: 'below', q: 'line 9' }).entries.map((e) => e.id), ['l96', 'l91'], 'both filters together');
    assert.equal(pageVoiceLog([{ t: 5, outcome: 'noise', heard: null }], { q: 'x' }).total, 0, 'a line without words never matches a search');
});

test('live: on page 2 new lines do not move the rows; they are counted for "N new, back to newest"', () => {
    let all = lines(60);
    const first = pageVoiceLog(all, {});
    // the viewer clicks Older: offset 25, until = the newest line there was
    const q = { offset: '25', until: String(first.newestT) };
    const before = pageVoiceLog(all, q);
    assert.equal(before.entries[0].id, 'l35');
    all = [...lines(3, 61), ...all];   // Studio sends three more lines
    const after = pageVoiceLog(all, q);
    assert.deepEqual(after.entries.map((e) => e.id), before.entries.map((e) => e.id), 'the same rows on page 2');
    assert.equal(after.newer, 3);
    assert.equal(after.total, 60);
    assert.equal(after.until, 1060);
    assert.equal(after.newestT, 1063);
    // back to newest: page 1 without until, the new lines on top
    const top = pageVoiceLog(all, {});
    assert.equal(top.entries[0].id, 'l63');
    assert.equal(top.newer, 0);
    // until is ignored on the first page: it is always live
    const p1 = pageVoiceLog(all, { offset: '0', until: '1060' });
    assert.deepEqual([p1.entries[0].id, p1.newer, p1.until], ['l63', 0, null]);
});

test('live: with a filter only matching new lines are counted; a pinned page that empties is page 1 again', () => {
    let all = lines(200);
    const q = { outcome: 'fired', offset: '25', until: '1200' };
    all = [{ id: 'n1', t: 1201, outcome: 'noise', heard: 'hello' }, { id: 'n2', t: 1202, outcome: 'fired', heard: 'scene two' }, ...all];
    const r = pageVoiceLog(all, q);
    assert.equal(r.offset, 25);
    assert.equal(r.newer, 1);
    const gone = pageVoiceLog([{ id: 'x', t: 9000, outcome: 'fired' }], q);
    assert.deepEqual([gone.offset, gone.until, gone.newer, gone.entries[0].id], [0, null, 0, 'x']);
});

test('studio: the 200 lines Studio keeps are paged, newest first; the cap and clear still apply', async () => {
    let t = 1_800_000_000_000;
    const store = { async getSettingsKey() { return null; }, async setSettingsKey() {}, async enabledAutomationsFor() { return []; }, async getProfile(id) { return { id, enabled: true }; } };
    const s = createStudioServices({ store, engine: {}, ingest: {}, now: () => t });
    const conn = { profileId: 9, kind: 'studio' };
    const many = Array.from({ length: 250 }, (_, i) => ({ id: `e-${i}`, t: t - 250 + i, phrase: `p${i}`, confidence: 0.8, threshold: 0.7, outcome: i % 2 ? 'fired' : 'below' }));
    await s.onRequest(conn, 'voice.log', { entries: many, replace: true });
    assert.equal(STUDIO_LIMITS.voiceLog, 200);
    const p = pageVoiceLog(s.voiceLog(9), { limit: '50' });
    assert.deepEqual([p.all, p.total, p.entries.length, p.entries[0].phrase], [200, 200, 50, 'p249']);
    const last = pageVoiceLog(s.voiceLog(9), { limit: '50', offset: '150', until: String(p.newestT) });
    assert.equal(last.entries.at(-1).phrase, 'p50', 'the oldest kept line');
    t += 20_000;
    await s.onRequest(conn, 'voice.log', { entries: [{ id: 'e-new', t: t - 5, phrase: 'brb', confidence: 0.9, threshold: 0.7, outcome: 'fired' }] });
    const still = pageVoiceLog(s.voiceLog(9), { limit: '50', offset: '150', until: String(p.newestT) });
    assert.equal(still.newer, 1);
    assert.equal(still.total, 199, 'the cap dropped the oldest line');
    s.clearVoiceLog(9);
    assert.equal(pageVoiceLog(s.voiceLog(9), {}).all, 0);
});

test('pages: the route pages with req.query; the dashboard sends the page and has the controls', () => {
    const routes = fs.readFileSync(path.join(root, 'dashboard/routes/stream-bot.js'), 'utf8');
    assert.match(routes, /import \{ pageVoiceLog \} from '\.\.\/\.\.\/core\/stream-bot\/voice-log-page\.js';/);
    assert.match(routes, /pageVoiceLog\(sb\.studio\?\.voiceLog \? sb\.studio\.voiceLog\(profile\.id\) : \[\], req\.query\)/);
    const js = fs.readFileSync(path.join(root, 'dashboard/public/js/stream-bot.js'), 'utf8');
    assert.match(js, /'\/stream\/bot\/api\/voice\/log\?' \+ p\.join\('&'\)/);
    for (const k of ['limit=', 'offset=', 'outcome=', 'q=', 'until=']) assert.ok(js.includes(`'${k}'`), k);
    assert.match(js, /new, back to newest/);
    const ejs = fs.readFileSync(path.join(root, 'dashboard/views/stream-bot/automations.ejs'), 'utf8');
    for (const id of ['sb-voice-log-outcome', 'sb-voice-log-q', 'sb-voice-log-newest', 'sb-voice-log-prev', 'sb-voice-log-next', 'sb-voice-log-page', 'sb-voice-log-count', 'sb-voice-log-per']) assert.ok(ejs.includes(`id="${id}"`), id);
    for (const o of ['fired', 'below', 'cooldown', 'disabled', 'noise']) assert.ok(ejs.includes(`<option value="${o}">`), o);
    const css = fs.readFileSync(path.join(root, 'dashboard/public/css/stream-bot.css'), 'utf8');
    assert.match(css, /\.cf-rows > form\.sb-filters\[hidden\]/);
    assert.doesNotMatch(css.slice(css.indexOf('the voice log a page at a time')), /#[0-9a-f]{3,6}\b/i, 'tokens only, so Dark, Light and Sand all work');
});
