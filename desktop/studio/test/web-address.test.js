'use strict';
/*
 * Voice browser, Task 1: src/main/web-address.js turns heard words into a checked https:// address (pure, never throws).
 * Covers hostOk, joinWords, spokenAddress (step 0), builtIn / platform / handleUrl (step 2), comUrl (step 3), searchUrl,
 * firstResultUrl, nicknameUrl and the shipped web-sites.json.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../src/main/web-address');

test('hostOk accepts real hosts and refuses everything else', () => {
    for (const h of ['youtube.com', 'orsokuma.com', 'www.twitch.tv', 'bbc.co.uk']) assert.equal(W.hostOk(h), true, h);
    const long = `${'a'.repeat(60)}.`.repeat(4) + 'com'; // 247 chars
    assert.equal(W.hostOk(long), true);
    for (const h of ['localhost', '127.0.0.1', '::1', 'foo', '-a.com', 'a-.com', 'a..com', '', 'a b.com', 'a_b.com', 'x.com/y', '0x7f.0.0.0x1', '0x7f.0x0.0x0.0x1', 'a.0xff', 'a.1e5',
        `${'a'.repeat(60)}.`.repeat(4) + 'a'.repeat(20) + '.com', null, undefined, 42]) assert.equal(W.hostOk(h), false, String(h));
    assert.equal(W.hostOk('a'.repeat(254)), false);
    assert.equal(W.hostOk(`${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(60)}.com`), false);
});

test('joinWords joins normalised words with nothing between them', () => {
    assert.equal(W.joinWords('certified multi tool'), 'certifiedmultitool');
    assert.equal(W.joinWords('juniper 420!'), 'juniper420');
    assert.equal(W.joinWords('dash dash profile'), 'dashdashprofile');
    assert.equal(W.joinWords(null), '');
});

test('spokenAddress reads words said as an address', () => {
    assert.equal(W.spokenAddress('orsokuma dot com'), 'https://orsokuma.com');
    assert.equal(W.spokenAddress('bbc dot co dot uk'), 'https://bbc.co.uk');
    assert.equal(W.spokenAddress('www dot twitch dot tv'), 'https://www.twitch.tv');
    assert.equal(W.spokenAddress('my site dot gg'), 'https://mysite.gg');
    assert.equal(W.spokenAddress('orsokuma 2 dot com'), 'https://orsokuma2.com');
    assert.equal(W.spokenAddress('youtube'), null);
    assert.equal(W.spokenAddress('127 dot 0 dot 0 dot 1'), null);
    assert.equal(W.spokenAddress('localhost dot com dot'), null);
    assert.equal(W.spokenAddress('dot com'), null);
    assert.equal(W.spokenAddress('orsokuma dot xyz'), null);
    assert.equal(W.spokenAddress('orsokuma dot dot com'), null);
    assert.equal(W.spokenAddress(''), null);
    assert.equal(W.spokenAddress(undefined), null);
});

test('final fix 1: spokenAddress reads an address Whisper wrote with dots ("youtube.com" arrives as "youtube com")', () => {
    assert.equal(W.spokenAddress('youtube com'), 'https://youtube.com');
    assert.equal(W.spokenAddress('orsokuma com'), 'https://orsokuma.com');
    assert.equal(W.spokenAddress('bbc co uk'), 'https://bbc.co.uk');
    assert.equal(W.spokenAddress('www orsokuma com'), 'https://orsokuma.com');
    assert.equal(W.spokenAddress('https orsokuma com'), 'https://orsokuma.com');
    assert.equal(W.spokenAddress('http www orsokuma com'), 'https://orsokuma.com');
    assert.equal(W.spokenAddress('certified multi tool com'), 'https://certifiedmultitool.com');
    for (const t of ['net', 'org', 'tv', 'gg', 'io', 'ca']) assert.equal(W.spokenAddress(`orsokuma ${t}`), `https://orsokuma.${t}`, t);
    // one word, only the scheme and the ending, an unknown ending, or a host that fails the check (a 70-letter label): nothing
    for (const bad of ['com', 'www com', 'https com', 'co uk', 'orsokuma xyz', 'orsokuma', 'youtube', `${'a'.repeat(70)} com`]) {
        assert.equal(W.spokenAddress(bad), null, bad);
    }
});

test('final fix 1: comUrl never builds <x>com.com from words that end in a spoken ending', () => {
    for (const w of ['youtube com', 'orsokuma net', 'bbc co uk', 'com', 'a tv']) assert.equal(W.comUrl(w), null, w);
    assert.equal(W.comUrl('kumabot').host, 'kumabot.com');
});

test('builtIn finds a home page by name', () => {
    assert.equal(W.builtIn('youtube'), 'https://www.youtube.com/');
    assert.equal(W.builtIn('you tube'), 'https://www.youtube.com/');
    assert.equal(W.builtIn('twitter'), 'https://x.com/');
    assert.equal(W.builtIn('kumabot'), null);
    assert.equal(W.builtIn(''), null);
    assert.equal(W.builtIn('youtube', { sites: [{ name: 'T', words: ['tube'], url: 'https://t.example/' }] }), null);
    assert.equal(W.builtIn('tube', { sites: [{ name: 'T', words: ['tube'], url: 'https://t.example/' }] }), 'https://t.example/');
});

test('platform names the blank of "on {platform}"', () => {
    assert.equal(W.platform('twitch'), 'twitch');
    assert.equal(W.platform('twitter'), 'x');
    assert.equal(W.platform('tik tok'), 'tiktok');
    assert.equal(W.platform('you tube'), 'youtube');
    for (const p of ['kick', 'instagram', 'github']) assert.equal(W.platform(p), p);
    assert.equal(W.platform('myspace'), null);
});

test('handleUrl builds a profile address from spoken words', () => {
    assert.equal(W.handleUrl('twitch', 'juniper 420'), 'https://www.twitch.tv/juniper420');
    assert.equal(W.handleUrl('youtube', 'mr beast'), 'https://www.youtube.com/@mrbeast');
    assert.equal(W.handleUrl('twitch', 'ab'), null);
    assert.equal(W.handleUrl('twitch', 'a'.repeat(26)), null);
    assert.equal(W.handleUrl('twitch', 'a'.repeat(25)), `https://www.twitch.tv/${'a'.repeat(25)}`);
    assert.equal(W.handleUrl('github', 'a'.repeat(31)), null);
    assert.equal(W.handleUrl('nowhere', 'abc'), null);
    assert.equal(W.handleUrl('x', ''), null);
    const dash = W.handleUrl('twitch', 'dash dash profile');
    assert.ok(dash.startsWith('https://www.twitch.tv/'));
    assert.ok(!dash.includes('-'));
});

test('comUrl makes the <name>.com candidate', () => {
    assert.deepEqual(W.comUrl('certifried multitool'), { host: 'certifriedmultitool.com', url: 'https://certifriedmultitool.com' });
    assert.equal(W.comUrl('certifried multitool').url, 'https://certifriedmultitool.com');
    assert.equal(W.comUrl('localhost'), null);
    assert.equal(W.comUrl(''), null);
    assert.equal(W.comUrl('a'.repeat(70)), null);
});

test('searchUrl and firstResultUrl encode the words', () => {
    assert.equal(W.searchUrl('how to bake bread'), 'https://www.google.com/search?q=how%20to%20bake%20bread');
    assert.equal(W.firstResultUrl('kumabot'), 'https://duckduckgo.com/?q=%5Ckumabot');
    assert.equal(W.searchUrl('a&b=c#d'), 'https://www.google.com/search?q=a%26b%3Dc%23d');
    assert.doesNotThrow(() => W.searchUrl('bad \ud800 surrogate'));
    assert.ok(W.firstResultUrl('x \ud800').startsWith('https://duckduckgo.com/?q=%5C'));
});

test('nicknameUrl makes a saved address safe', () => {
    assert.equal(W.nicknameUrl('orsokuma.com'), 'https://orsokuma.com');
    assert.equal(W.nicknameUrl('  orsokuma.com  '), 'https://orsokuma.com');
    assert.equal(W.nicknameUrl('https://orsokuma.com/live'), 'https://orsokuma.com/live');
    assert.equal(W.nicknameUrl('http://orsokuma.com'), 'http://orsokuma.com');
    assert.equal(W.nicknameUrl('javascript:alert(1)'), null);
    assert.equal(W.nicknameUrl('file:///C:/x'), null);
    assert.equal(W.nicknameUrl('https://127.0.0.1/'), null);
    assert.equal(W.nicknameUrl('localhost'), null);
    assert.equal(W.nicknameUrl('ftp://orsokuma.com'), null);
    assert.equal(W.nicknameUrl('https://user:pw' + '@orsokuma.com'), null);
    assert.equal(W.nicknameUrl('https://orsokuma.com\\@evil.com'), null);
    assert.equal(W.nicknameUrl('https://orsokuma.com/a b'), null);
    assert.equal(W.nicknameUrl(`https://orsokuma.com/${'a'.repeat(300)}`), null);
    assert.equal(W.nicknameUrl(''), null);
    assert.equal(W.nicknameUrl(null), null);
});

test('every shipped address is https with a checked host', () => {
    assert.ok(W.SITES.sites.length >= 16);
    for (const s of W.SITES.sites) {
        assert.ok(s.url.startsWith('https://'), s.name);
        assert.equal(W.hostOk(new URL(s.url).hostname), true, s.name);
        assert.ok(Array.isArray(s.words) && s.words.length, s.name);
    }
    for (const [id, p] of Object.entries(W.SITES.platforms)) {
        assert.ok(p.url.startsWith('https://') && p.url.includes('{h}'), id);
        assert.equal(W.hostOk(new URL(p.url.replace('{h}', 'abc')).hostname), true, id);
        assert.ok(p.min >= 1 && p.max >= p.min, id);
    }
    assert.deepEqual(Object.keys(W.SITES.platforms).sort(), ['github', 'instagram', 'kick', 'tiktok', 'twitch', 'x', 'youtube']);
});

test('residual (c): web-address exports only what is used (no saidWithDot)', () => {
    assert.equal(W.saidWithDot, undefined);
    assert.doesNotMatch(require('node:fs').readFileSync(require.resolve('../src/main/web-address'), 'utf8'), /saidWithDot/);
});
