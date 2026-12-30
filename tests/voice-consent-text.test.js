/*
 * What people are told about where a cloned voice may speak (core/voice-clone/consent-text.js, /legal/voice, /privacy, /legal/data) against
 * what the code allows (core/voice-clone/policy.js), and the rule that a changed consent text gets a new version. No database.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONSENT_SECTIONS, CONSENT_VERSION, CONSENT_SHA256, consentPlainText } from '../core/voice-clone/consent-text.js';
import { mayUseOwnVoice, readerVoiceAllowed } from '../core/voice-clone/policy.js';
import { CATEGORIES, LEGAL_DOCS } from '../dashboard/content/legal/data-inventory.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';

const views = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'dashboard/views');
const render = (template, locals) => createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, `${template}.ejs`), { user: null, uiTheme: 'dark', uiStyle: 'cards', uiDensity: 'comfortable', csrfToken: 't', ...locals });
const OWNER = '100000000000000001', OTHER = '100000000000000002';

/** Every version people may have signed. A signed text never changes: a new text gets a new version and a new line here. */
const TEXTS = {
    'v2-2026-11-21': 'bc71b90ee0a3eeab2d4d7958ffe91d4a591e5b0c47ea7fd62ff18615813121d3',
    'v3-2026-12-29': 'f68249aa2193f872db633ed6b1cb3da43ce238488344d60476184dd438d685ca',
};

test('a changed consent text has a new version', () => {
    assert.ok(TEXTS[CONSENT_VERSION], `${CONSENT_VERSION}: add it to TEXTS with its SHA-256 (${CONSENT_SHA256})`);
    assert.equal(CONSENT_SHA256, TEXTS[CONSENT_VERSION], `the text of ${CONSENT_VERSION} changed: give it a new version (consent-text.js)`);
    assert.ok(CONSENT_VERSION.length <= 24, 'voice_clone_consents.text_version holds 24 characters');
});

test('other people\'s messages in a cloned voice: only with the owner\'s permission, in their own places, and every text says so', async () => {
    for (const feature of ['viewer_tts', 'alert', 'chat_reader']) {
        const ask = (o) => mayUseOwnVoice({ feature, text: 'hi', profileOwnerId: OWNER, voiceOwnerId: OWNER, ...o }).ok;
        assert.equal(ask(), false, `${feature}: not without permission`);
        assert.equal(ask({ viewerTextAllowed: true }), true, `${feature}: with permission`);
        assert.equal(ask({ viewerTextAllowed: true, profileOwnerId: OTHER }), false, `${feature}: never in someone else's profile`);
    }
    assert.equal(readerVoiceAllowed({ voiceOwnerId: OWNER, authorId: OWNER }), true, 'their own messages');
    assert.equal(readerVoiceAllowed({ voiceOwnerId: OWNER, authorId: OTHER, viewerTextAllowed: true, ownerManagesGuild: false }), false);

    const legal = await render('legal-voice', {
        consent: { sections: CONSENT_SECTIONS, version: CONSENT_VERSION, sha: CONSENT_SHA256 }, thresholdVersion: 't1', base: { name: 'b', sha256: 'a'.repeat(64) },
        limits: { samplePurgeAfterTrainingDays: 7, sampleRetentionDays: 30, deletionBackupDays: 7 }, gpu: { startHour: 2, endHour: 14 },
    });
    const privacy = await render('privacy-tailwind', {});
    const row = CATEGORIES.flatMap((c) => c.rows).find((r) => /^Your trained voice model/.test(r.data));
    const plain = (s) => s.replace(/&rsquo;|&#39;/g, '\'').replace(/<[^>]+>/g, '');
    for (const [where, text] of [['consent text', consentPlainText()], ['/legal/voice', plain(legal)], ['/privacy', plain(privacy)], ['/legal/data', row.purpose]]) {
        assert.ok(/other people's messages[^.]*only if you allow (it|that)/i.test(text), `${where}: only if you allow it`);
        assert.ok(!/never (used to )?reads? (out )?(your )?viewers' messages|never viewers' messages/i.test(text), `${where}: no "never" any more`);
    }
    assert.ok(legal.includes(CONSENT_VERSION) && legal.includes('id="changes"'));
    assert.equal(LEGAL_DOCS.find((d) => d.href === '/legal/voice').updated, '2026-12-29');
});
