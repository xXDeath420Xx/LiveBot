import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from './fixtures/page-script.js';
import { createOverlayStore } from '../core/stream-bot/overlays/store.js';
import { createOverlayService } from '../core/stream-bot/overlays/service.js';
import { withDefaults } from '../core/stream-bot/overlays/config.js';

/*
 * Overlays (SBOT-27): Copy makes the same overlay again with its own address, and the four kinds that had no Test button (now playing,
 * counter, text and media, sponsors) show something made up for a moment and then what is real again. No database, no network.
 */
function fakeDb(rows) {
    return { rows, query: async (sql, p) => {
        if (/^INSERT/.test(sql)) { const id = rows.length + 1; rows.push({ id, profile_id: p[0], type: p[1], name: p[2], key_hash: p[3], key_enc: p[4], key_hint: p[5], config: p[6], state: '{}' }); return [{ insertId: id }]; }
        if (/^UPDATE.*SET state/.test(sql)) { const r = rows.find((x) => x.profile_id === p[1] && x.id === p[2]); if (r) r.state = p[0]; return [{ affectedRows: r ? 1 : 0 }]; }
        return [rows.filter((r) => r.profile_id === p[0] && (p.length < 2 || r.id === p[1]))];
    } };
}

test('Copy: the same settings and progress, another name and its own address; somebody else\'s overlay cannot be copied', async () => {
    const db = fakeDb([]);
    const store = createOverlayStore({ db });
    const first = await store.create(7, { type: 'goal', name: 'Sub goal', config: { title: 'Subs', target: 250 } });
    await store.setState(7, first.overlay.id, { current: 40 });
    const made = await store.copy(7, first.overlay.id);
    assert.deepEqual([made.overlay.name, made.overlay.config.target, (await store.get(7, made.overlay.id)).state], ['Sub goal (copy)', 250, { current: 40 }]);
    assert.notEqual(made.key, first.key);
    assert.equal((await store.copy(7, first.overlay.id)).overlay.name, 'Sub goal (copy 2)');
    assert.equal(await store.copy(8, first.overlay.id), null);
    assert.equal(db.rows.length, 3);
});

const page = () => ({ sent: [], send(e, d) { this.sent.push([e, JSON.parse(JSON.stringify(d))]); return true; }, close() {} });
/** The overlay page OBS opens, drawn from the frames the server sent. */
const drawn = async (type, frames) => {
    const p = await openPage({ view: 'stream-bot/overlay', scripts: ['stream-bot-overlay.js'], locals: { ok: true, type, pageData: JSON.stringify({ type, base: '/x', preview: false, sound: false, demo: true }) } });
    for (const [name, data] of frames) p.window.__sboFeed(name, data);
    return p.document.body.textContent.replace(/\s+/g, ' ');
};

test('Test: something made up is on screen, and after a moment what is real again', async () => {
    const svc = createOverlayService({ store: { variableStore: { get: async () => '4' } }, ostore: { touch: async () => {} }, timers: false, limits: { sampleMs: 40 } });
    const real = { counter: /Deaths4/, nowplaying: /^((?!Paper Lanterns).)*$/, sponsors: /Real sponsor/ };
    const sample = { counter: /Deaths13/, nowplaying: /Paper Lanterns.*Requested by MapleFan_88/, sponsors: /Maple Hollow Coffee/, canvas: /This is how your text looks/ };
    const config = { counter: { key: 'deaths', label: 'Deaths' }, nowplaying: { showRequester: true }, sponsors: { items: 'Real sponsor' }, canvas: {} };
    let id = 50;
    for (const type of ['counter', 'nowplaying', 'sponsors', 'canvas']) {
        const obs = page();
        id += 1;
        await svc.attach({ id, profileId: 7, type, name: type, config: withDefaults(type, config[type]) }, obs);
        assert.equal((await svc.testWidget(7, id)).sent, 1, type);
        const during = [...obs.sent];
        await new Promise((r) => setTimeout(r, 120));
        assert.match(await drawn(type, during), sample[type], type);
        if (type !== 'canvas') assert.match(await drawn(type, obs.sent), real[type], `${type} afterwards`);
    }
    assert.equal((await svc.testWidget(8, id)).sent, 0, 'another profile');
    svc.close();
});

test('the list: Copy opens the copy, and says why when it cannot', async () => {
    const overlays = [3, 4].map((id) => ({ id, name: `Alerts ${id}`, type: 'alerts', typeLabel: 'Alert box', summary: '22 of 22 alerts on', online: 0, lastSeenAt: null }));
    const p = await openPage({ view: 'stream-bot/overlays', scripts: ['stream-bot-overlays.js'], routes: { 'POST /stream/bot/api/overlays/3/copy': { ok: true, id: 77 }, 'POST /stream/bot/api/overlays/4/copy': { status: 404, ok: false, error: 'That overlay does not exist.' } },
        locals: { active: 'overlays', pageTitle: 'Overlays', profile: { id: 7 }, ready: true, overlays, media: [], usedBytes: 0, studioOnline: false, form: { types: [], limits: { overlays: 200 } }, mediaLimits: { count: 500, fileBytes: 1048576, totalBytes: 1048576 } } });
    await p.click(p.$('[data-copy-overlay="4"]'));
    assert.equal(p.text('#sbo-msg-text'), 'That overlay does not exist.');
    await p.click(p.$('[data-copy-overlay="3"]'));
    assert.equal(p.window.location.href, '/stream/bot/overlays/77');
});
