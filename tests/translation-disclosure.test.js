/*
 * Where translated text goes, said truthfully: Google Translate gets it first (core/translate/translator.js), so the settings page,
 * the guide, the privacy pages and the notices in a voice channel say that. No database, no Discord, no network.
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIRST_ENGINE } from '../core/translate/translator.js';
import { startNotice, joinNotice, TRANSLATED_NOW_NOTICE } from '../core/translate/captions.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { getGuide, inline } from '../dashboard/content/guides/index.js';
import { CATEGORIES } from '../dashboard/content/legal/data-inventory.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import pool from '../utils/db.js';
import { _SessionForTests as Session } from '../core/voice-transcription-manager.js';

const views = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'dashboard/views');

test('the start and join notices say that translated captions go to Google, and only then', () => {
    const start = (translated) => startNotice({ channel: '<#100000000000000010>', starter: 'Ann_B', sessionId: 7, translated });
    assert.match(start(true), /also translated[^\n]*Google Translate[^\n]*`\/tools translate opt-out`/);
    assert.doesNotMatch(start(false), /Google|translated/);
    for (const t of [start(true), start(false)]) {
        assert.match(t, /session #7\)\. Ann\\_B started live captions for <#100000000000000010>/);
        assert.match(t, /`\/voice privacy opt-out`/);
    }
    assert.match(joinNotice({ name: 'Bo', translated: true }), /Bo, this voice channel is being transcribed.*Google Translate/);
    assert.doesNotMatch(joinNotice({ name: 'Bo' }), /Google/);
    assert.doesNotMatch(joinNotice({ name: 'Bo', optedOut: true, translated: true }), /Google/, 'nothing of theirs is captioned or translated');
});

test('translated captions switched on during a session are announced once, in both channels', async () => {
    const sent = [];
    const channel = (id) => ({ id, send: async (m) => { sent.push([id, m]); } });
    let on = 0;
    const db = mock.method(pool, 'execute', async () => [[{ enabled: 1, voice_captions: on, languages: '["en","de"]' }]]);
    const net = mock.method(globalThis, 'fetch', async () => ({ ok: true }));
    try {
        const { invalidateTranslationConfig } = await import('../core/translate/config.js');
        const s = Object.assign(Object.create(Session.prototype), {
            guild: { id: '100000000000000001' }, channel: channel('vc'), captionChannel: channel('text'), captions: {}, translation: null, settingsCheck: null, rowId: 7,
        });
        const again = async () => { s.settingsCheckedAt = 0; invalidateTranslationConfig(s.guild.id); await s.refreshSettings(); };
        await again();
        assert.equal(s.translation, null);
        assert.equal(sent.length, 0, 'still off: nothing to say');
        on = 1;
        await again();
        assert.deepEqual(s.translation?.languages, ['en', 'de']);
        assert.deepEqual(sent.map(([id]) => id), ['vc', 'text']);
        for (const [, m] of sent) { assert.equal(m.content, TRANSLATED_NOW_NOTICE); assert.deepEqual(m.allowedMentions, { parse: [] }); }
        assert.match(TRANSLATED_NOW_NOTICE, /Google Translate/);
        await again();
        assert.equal(sent.length, 2, 'said once');
        s.captionChannel = s.channel;
        on = 0; await again(); on = 1; await again();
        assert.equal(sent.length, 3, 'captions in the voice channel\'s own chat: one message');
    } finally { db.mock.restore(); net.mock.restore(); }
});

test('the Translation page, its guide and the privacy pages name Google first, as the translator does', async () => {
    assert.equal(FIRST_ENGINE, 'google');
    const note = FEATURE_SPECS.translation.note;
    const guide = getGuide('translation').notes.find((n) => /Google/.test(n));
    for (const [where, text] of [['page note', note], ['guide', guide]]) {
        const google = text.indexOf('Google Translate'), own = text.indexOf('own translator');
        assert.ok(google >= 0 && own > google, `${where}: Google first, our own translator as the fallback`);
        assert.doesNotMatch(text, /only if (it|that) is down/i, where);
    }
    assert.match(inline(guide), /href="\/privacy#translation"/);
    const rows = CATEGORIES.flatMap((c) => c.rows).filter((r) => /Google Translate/.test(r.where));
    assert.equal(rows.length, 1, '/legal/data has a row for translated text');
    const html = await createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'privacy-tailwind.ejs'), { user: null, uiTheme: 'dark', uiStyle: 'cards', uiDensity: 'comfortable', csrfToken: 't' });
    assert.match(html, /<h3 id="translation">/);
    assert.match(html, /href="#translation"/);
});
