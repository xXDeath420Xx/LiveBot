/*
 * Streamers have the dashboard open while they are live, so whatever is typed or shown there may be seen by everybody. A field that takes
 * a key, a token or a password is covered, and so is an address with a key in it (29 December 2026: the Restream page took a stream key in
 * clear letters, and about 20 other fields and addresses did the same). data-secret covers a field and gives it a Show button
 * (dashboard/public/js/cf-dialog.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openPage } from './fixtures/page-script.js';
import { catalog } from '../dashboard/services/stream-bot-view.js';
import { EXTRA_EVENT_TYPES } from '../core/stream-bot/extras/events.js';

const ROOT = path.join(import.meta.dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const files = ['dashboard/views', 'dashboard/routes', 'dashboard/services', 'dashboard/public/js']
    .flatMap((dir) => fs.readdirSync(path.join(ROOT, dir), { recursive: true }).map((f) => `${dir}/${String(f).replaceAll('\\', '/')}`))
    .filter((f) => /\.(ejs|js)$/.test(f) && !f.endsWith('/wrmanager.js'));

/** Every <input> and <textarea> tag of a file, to its own ">" (not the one of an EJS tag or a value inside it). */
function* fields(source) {
    for (const { index } of source.matchAll(/<(?:input|textarea)\b/g)) {
        let end = index, quote = '';
        for (; end < source.length; end++) {
            const two = source.slice(end, end + 2), c = source[end];
            if (two === '<%') { end = source.indexOf('%>', end) + 1; if (!end) break; continue; }
            if (quote) { if (c === quote) quote = ''; } else if (c === '"' || c === "'") quote = c; else if (c === '>') break;
        }
        yield source.slice(index, end + 1);
    }
}
const attribute = (tag, name) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? '';

/** Not secrets, although the name sounds like one. */
const NO_SECRET = {
    'prz-key': 'the prize itself, which the winner has just asked to see',
    'fx-key': 'the chat word that starts an effect', 'sbo-key': 'the name of a counter',
    'eco-pass-name': 'the name of the season pass', 'sws-pool': 'the name of a list of prize keys', 'sbd-key-label': 'the name of a phone',
    tokenToDecode: 'the page exists to look into a token, in the browser alone',
    'sb-test-<%= key %>': 'a value for a test run',
};

test('a field for a key, a token or a password is covered', () => {
    const clear = [], seen = new Set();
    for (const file of files) for (const tag of fields(read(file))) {
        const type = attribute(tag, 'type') || 'text';
        if (['hidden', 'checkbox', 'radio', 'number', 'color', 'file', 'range', 'date', 'search'].includes(type)) continue;
        const names = ['id', 'name', 'aria-label'].map((a) => attribute(tag, a));
        if (!/pass(word|wd|phrase)?\b|token|secret|webhook url|channel_webhooks|api[-_ ]?key|[-_ ]keys?\b|\bpin\b|gift-code|cookie/i.test(names.join(' '))) continue;
        const known = names.find((n) => n in NO_SECRET);
        if (known) { seen.add(known); continue; }
        if (type !== 'password' && !tag.includes('data-secret')) clear.push(`${file}: ${tag.replace(/\s+/g, ' ').slice(0, 120)}`);
    }
    assert.deepEqual(clear, [], 'type="password" data-secret');
    assert.deepEqual(Object.keys(NO_SECRET).filter((n) => !seen.has(n)), [], 'exceptions nobody needs any more');
});

test('a dialog that asks for a password or a key covers it', () => {
    const asked = files.flatMap((f) => [...read(f).matchAll(/CFDialog\.field\([^;]*?label: ([^,}]+)[^;]*;/g)].map((m) => [f, m[1], m[0]]));
    const secret = asked.filter(([, label]) => /password|token|\bkey\b|secret/i.test(label));
    assert.ok(secret.length >= 3, `${secret.length} found`);
    for (const [f, label, call] of secret) assert.match(call, /secret: true/, `${f}: ${label}`);
});

test('an address with a key in it is covered where it is shown', () => {
    for (const [file, id] of [
        ['stream', 'streamKey'], ['stream-bot/devices', 'sb-pair-code'], ['stream-bot/decks', 'sbd-newkey-url'], ['stream-bot/music', 'sbm-overlay-url'],
        ['stream-bot/overlay-edit', 'sbo-url'], ['stream-bot/overlay-edit', 'sbo-lb-<%= k.value %>'], ['stream-bot/overlay-edit', 'sbo-lt-<%= k.value %>'],
        ['stream-bot/_watch-overlay-settings', 'sbw-url'],   // the OBS password typed above it is a part of this one
        ['stream-bot/community-media', 'sbc-page-url'], ['studio-web-developer', 'dv-key'], ['studio-web-editors', 'swe-link'], ['studio-web-tts', 'tts-status-url'],
        ['partials/manage/kofi', 'kofiUrl'], ['partials/manage/throne', 'cfk-throne-wh-url'],
    ]) {
        const tag = [...fields(read(`dashboard/views/${file}.ejs`))].find((t) => attribute(t, 'id') === id);
        assert.ok(tag, `${file}: #${id}`);
        assert.deepEqual([attribute(tag, 'type'), /\bdata-secret\b/.test(tag), /\breadonly\b/.test(tag)], ['password', true, true], `${file}: #${id}`);
    }
});

test('the address of a "webhook received" automation, and its signing secret, stand nowhere in clear letters', async () => {
    const hook = { key: 'aaaa-aaaa-aaaa-aaaa', secret: 'bbbb-bbbb-bbbb-bbbb' };
    const automation = { id: 5, name: 'From my shop', trigger_type: 'webhook.in', trigger_config: { hook }, actions: [], enabled: true, conditions: [] };
    const p = await openPage({ view: 'stream-bot/automation-edit', scripts: ['stream-bot.js'], locals: { active: 'automations', pageTitle: automation.name, profile: { id: 7 }, automation,
        editorData: { automation, catalog: { ...catalog(), events: EXTRA_EVENT_TYPES.map((t) => ({ test: [], ...t })) }, automations: [], guilds: [], guildChannels: {}, linkedPlatforms: ['twitch'], atLimit: false, max: 50, studio: null } } });
    const covered = p.$$('input.sb-hook-url');
    assert.deepEqual(covered.map((i) => [i.getAttribute('type'), i.getAttribute('aria-label'), i.value]),
        [['password', 'Webhook address', `https://example.com/stream/bot/hook/${hook.key}`], ['password', 'Signing secret', hook.secret]]);
    p.$$('script').forEach((s) => s.remove());
    for (const secret of [hook.key, hook.secret]) assert.equal(p.document.body.textContent.includes(secret), false);
});
