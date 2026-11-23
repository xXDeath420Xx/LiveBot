// Go-live announcement templates (utils/announce-template.js): placeholders, the save check, the renderer's
// safety net for bad stored templates, and that every save site and renderer uses the shared module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    ANNOUNCE_PLACEHOLDERS, placeholderKeys, validateAnnounceTemplate, renderAnnounceTemplate,
    suggestPlaceholder, braceProblem, unknownTokens, looksLikeUrl, firstTodayFor,
} from '../utils/announce-template.js';

const VARS = { username: 'Kara', streamer: 'Kara', platform: 'Twitch', url: 'https://twitch.tv/karabi420', title: 'Chill', game: 'Minecraft', everyone: '@everyone' };

test('the placeholder list is the one the announcer fills', () => {
    assert.deepEqual(ANNOUNCE_PLACEHOLDERS.map(p => p.key), ['streamer', 'username', 'platform', 'url', 'title', 'game', 'everyone']);
    assert.deepEqual(placeholderKeys({ tiktok: true }).slice(-2), ['description', 'here']);
});

test('valid templates pass, empty is fine', () => {
    for (const t of [null, '', '   ', 'Live now!', '{streamer} is live on {platform}! {url}', '{Streamer} plays {GAME}: { title } {everyone}']) {
        assert.equal(validateAnnounceTemplate(t).ok, true, String(t));
    }
    assert.equal(validateAnnounceTemplate('{description}', { tiktok: true }).ok, true);
    assert.equal(validateAnnounceTemplate('{description}').ok, false);
});

test('the GarudaOne0 template is rejected with a "did you mean" for both tokens', () => {
    const r = validateAnnounceTemplate('{GarudaOne0} is Flying High! {https://twitch.tv/garudaone0}');
    assert.equal(r.ok, false);
    assert.deepEqual(r.problems, [
        { token: 'GarudaOne0', suggestion: 'streamer' },
        { token: 'https://twitch.tv/garudaone0', suggestion: 'url' },
    ]);
    assert.match(r.error, /`\{GarudaOne0\}` isn't a placeholder\. Did you mean `\{streamer\}`\?/);
    assert.match(r.error, /Did you mean `\{url\}`\?/);
    assert.match(r.error, /Valid placeholders: \{streamer\}, \{username\}, \{platform\}, \{url\}, \{title\}, \{game\}, \{everyone\}\./);
});

test('suggestions: aliases, links, typos, names', () => {
    assert.equal(suggestPlaceholder('name'), 'streamer');
    assert.equal(suggestPlaceholder('link'), 'url');
    assert.equal(suggestPlaceholder('category'), 'game');
    assert.equal(suggestPlaceholder('twitch.tv/someone'), 'url');
    assert.equal(suggestPlaceholder('www.kick.com/x'), 'url');
    assert.equal(suggestPlaceholder('streamr'), 'streamer');
    assert.equal(suggestPlaceholder('titel'), 'title');
    assert.equal(suggestPlaceholder('@SomeChannel_99'), 'streamer');
    assert.equal(suggestPlaceholder('two words here!'), null);
    assert.equal(looksLikeUrl('https://x.y/z'), true);
    assert.equal(looksLikeUrl('GarudaOne0'), false);
});

test('unbalanced and nested braces are rejected', () => {
    assert.equal(braceProblem('{streamer is live'), 'unclosed');
    assert.equal(braceProblem('streamer} is live'), 'unopened');
    assert.equal(braceProblem('{{streamer}}'), 'nested');
    assert.equal(braceProblem('{streamer} {url}'), null);
    for (const t of ['{streamer is live', 'live} now', '{{url}}']) {
        const r = validateAnnounceTemplate(t);
        assert.equal(r.ok, false, t);
        assert.match(r.error, /Valid placeholders:/);
    }
    assert.deepEqual(unknownTokens('{a} {url} {a} {b}'), ['a', 'b']);
});

test('render fills placeholders case-insensitively and does not rescan values', () => {
    assert.equal(renderAnnounceTemplate('{streamer} on {PLATFORM}: { url }', VARS), 'Kara on Twitch: https://twitch.tv/karabi420');
    // A title containing a placeholder or a $& pattern is inserted as typed.
    assert.equal(renderAnnounceTemplate('{title}', { ...VARS, title: '{url} $& $1' }), '{url} $& $1');
    assert.equal(renderAnnounceTemplate('', VARS), '');
    assert.equal(renderAnnounceTemplate('{url}', { url: undefined }), '');
});

test('render safety net: a link token becomes {url}, other unknown tokens lose their braces, reported once', () => {
    const seen = [];
    const out = renderAnnounceTemplate('{GarudaOne0} is Flying High! {https://twitch.tv/garudaone0}', VARS, { onUnknown: t => seen.push(t) });
    assert.equal(out, 'GarudaOne0 is Flying High! https://twitch.tv/karabi420');
    assert.deepEqual(seen, [['GarudaOne0', 'https://twitch.tv/garudaone0']]);
    assert.equal(renderAnnounceTemplate('{streamer} live', VARS, { onUnknown: () => { throw new Error('x'); } }), 'Kara live');
    assert.equal(renderAnnounceTemplate('hi {oops}', VARS, { onUnknown: () => { throw new Error('hook errors are swallowed'); } }), 'hi oops');
});

test('firstTodayFor: once per key per UTC day', () => {
    const day1 = Date.UTC(2026, 10, 23, 1);
    assert.equal(firstTodayFor('g1', day1), true);
    assert.equal(firstTodayFor('g1', day1 + 3600e3), false);
    assert.equal(firstTodayFor('g2', day1), true);
    assert.equal(firstTodayFor('g1', day1 + 86400e3), true);
});

test('every renderer and save site uses the shared module (no private replace chains)', () => {
    const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
    for (const p of ['utils/announcer.js', 'jobs/tiktok-video-checker.js', 'dashboard/routes/api/features/streaming.js']) {
        const src = read(p);
        assert.match(src, /renderAnnounceTemplate\(/, `${p} renders with the shared module`);
        assert.doesNotMatch(src, /\.replace\(\/\{(streamer|username|url)\}\/g/, `${p} has no private replace chain`);
    }
    const server = read('dashboard/server.js');
    assert.ok((server.match(/validateAnnounceTemplate\(/g) || []).length >= 7, 'dashboard/server.js checks every template save');
    for (const p of ['dashboard/routes/api/features/streaming.js', 'dashboard/routes/features/streaming.js', 'commands/admin/shoutout.js',
        'commands/community/rumble.js', 'commands/community/social-streamer-handler.js']) {
        assert.match(read(p), /validateAnnounceTemplate\(/, `${p} checks the template before saving`);
    }
    assert.match(server, /app\.get\('\/js\/announce-template\.js'/, 'the dashboard serves the module to the browser');
    assert.doesNotMatch(read('utils/announce-template.js'), /^import /m, 'the module stays import-free (served to the browser)');
});
