import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import pool from '../utils/db.js';
import { miniDb } from './fixtures/mini-sql.js';
import { mayBeNamedClause } from '../core/privacy-settings.js';
import { CARD_BYTES, cardJson, levelBoardCard, streamerCard } from '../dashboard/services/discord-card.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import levelBoard from '../dashboard/routes/public-leaderboard.js';

/*
 * The rich previews of our links in Discord. Discord drops the whole preview when a card breaks one of its rules
 * (docs.discord.com/developers/link-previews/component-embeds), so valid() below is those rules.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
const G = '100000000000000001';
const NOW = Date.parse('2026-12-29T18:00:00Z');

const KEYS = { 1: ['type', 'components'], 2: ['type', 'style', 'label', 'url'], 9: ['type', 'components', 'accessory'], 10: ['type', 'content'], 11: ['type', 'media'], 14: ['type'], 17: ['type', 'accent_color', 'components'] };
/** The card a page holds, checked against Discord's rules. */
function valid(json) {
    assert.ok(Buffer.byteLength(json) <= 3000, `${Buffer.byteLength(json)} bytes`);
    assert.doesNotMatch(json, /[<>&\u2028\u2029]/, 'nothing that could end the script block');
    const card = JSON.parse(json);
    assert.deepEqual([Object.keys(card), card.component.type], [['component'], 17]);
    let count = 0;
    const walk = (c, inside) => {
        count++;
        assert.ok(KEYS[c.type], `component type ${c.type}`);
        for (const k of Object.keys(c)) assert.ok(KEYS[c.type].includes(k), `type ${c.type}: ${k}`);
        if (c.type === 17) assert.equal(inside, null, 'one container, on top');
        if (c.type === 2) assert.ok(c.style === 5 && c.label.length <= 80 && /^https:\/\//.test(c.url), 'link buttons only');
        if (c.type === 9) assert.ok(c.accessory && c.components.length <= 3 && c.components.every((x) => x.type === 10));
        if (c.type === 1) assert.ok(c.components.length >= 1 && c.components.length <= 5);
        if (c.type === 11) assert.match(c.media.url, /^https:\/\/.{1,2040}$/);
        if (c.type === 10) assert.ok(c.content.trim());
        for (const x of [...(c.components || []), ...(c.accessory ? [c.accessory] : [])]) walk(x, c);
    };
    walk(card.component, null);
    assert.ok(count <= 40);
    return card.component.components;
}

const guild = { id: G, name: 'Maple Hollow', icon: 'a1b2c3', memberCount: 1204 };
const row = (rank, displayName, level = 50 - rank) => ({ rank, userId: String(300000000000000000n + BigInt(rank)), displayName, username: `user${rank}`, avatarURL: 'https://cdn.discordapp.com/embed/avatars/0.png', level, xp: 5, totalXP: level * 1000, xpForNext: 100, xpProgress: 5 });
const board = (users, more = {}) => levelBoardCard({ guild: { ...guild, ...more }, users, total: 340, url: `https://example.org/lb/${G}`, now: NOW });

test('the level board: its first five, from when they are, and a button to the page', () => {
    const [head, , top, when, buttons] = valid(board(['Juniper', 'Rowan', 'Sorrel', 'Fern', 'Moss', 'Sixth'].map((n, i) => row(i + 1, n))));
    assert.equal(head.components[0].content, `## [Maple Hollow](https://example.org/lb/${G})\nLevel leaderboard: 1,204 members, 340 ranked`);
    assert.equal(head.accessory.media.url, `https://cdn.discordapp.com/icons/${G}/a1b2c3.png?size=128`);
    assert.equal(top.content, ['1. **Juniper**: level 49, 49,000 XP', '2. **Rowan**: level 48, 48,000 XP', '3. **Sorrel**: level 47, 47,000 XP', '4. **Fern**: level 46, 46,000 XP', '5. **Moss**: level 45, 45,000 XP'].join('\n'));
    assert.equal(when.content, `-# Standings from <t:${NOW / 1000}:f>`);
    assert.deepEqual(buttons.components, [{ type: 2, style: 5, label: 'Open the leaderboard', url: `https://example.org/lb/${G}` }]);
    assert.equal(valid(board([row(1, 'Juniper')], { icon: null }))[0].type, 10, 'a server without a picture');
    assert.equal(board([]), null, 'nobody ranked: the plain preview');
});

test('names are only text: no mention, link, heading or end of the script', () => {
    const evil = ['@everyone', '<@300000000000000001>', '[free](https://bad.example)', 'https://bad.example/x', '</script><script>alert(1)</script>'];
    const content = valid(board(evil.map((n, i) => row(i + 1, n)), { name: '](https://bad.example) **x**' })).map((c) => c.content || c.components?.[0].content || '').join('\n');
    assert.doesNotMatch(content, /@everyone|[^\\]<@|https:\/\/bad\.example|\[free\]\(/);
    assert.match(content, /@\u200beveryone/);
});

test('a card that is too big is left out, with the longest names there are it still fits', () => {
    assert.equal(cardJson([{ type: 10, content: 'x'.repeat(CARD_BYTES) }]), null);
    assert.ok(cardJson([{ type: 10, content: 'x'.repeat(CARD_BYTES - 90) }]));
    assert.equal(cardJson([{ type: 10, content: '<'.repeat(600) }]), null, 'escapes count as written: 600 times six bytes');
    valid(board(Array.from({ length: 5 }, (_, i) => row(i + 1, '\u6b66'.repeat(32))), { name: '\u6b66'.repeat(100) }));
});

const streamer = (more = {}) => ({ name: 'Maple', about: 'Cosy farming', channels: [{ platform: 'twitch', name: 'Maple', url: 'https://twitch.tv/maple' }, { platform: 'kick', name: 'Maple', url: 'https://kick.com/maple' }, { platform: 'youtube', name: 'Maple YT', url: null }],
    commandSets: [{ commands: [{}, {}] }, { commands: [{}] }], schedule: [{ start: '2027-01-01T19:00:00Z', title: 'New Year stream', category: 'Tide Runner' }, { start: 'soon', title: 'x' }, { start: '2027-01-02T19:00:00Z', title: '', category: '' }], ...more });

test('the streamer page: who, the next streams in each reader\'s own time, and where to watch', () => {
    const [head, , next, commands, buttons] = valid(streamerCard({ view: streamer() }));
    assert.equal(head.content, '## Maple\nCosy farming');
    assert.equal(next.content, `**Next streams**\n<t:${Date.parse('2027-01-01T19:00:00Z') / 1000}:f> New Year stream (Tide Runner)\n<t:${Date.parse('2027-01-02T19:00:00Z') / 1000}:f>`);
    assert.equal(commands.content, '-# 3 chat commands on the page');
    assert.deepEqual(buttons.components.map((b) => [b.label, b.url]), [['Watch on Twitch', 'https://twitch.tv/maple'], ['Watch on Kick', 'https://kick.com/maple']]);
    const bare = valid(streamerCard({ view: streamer({ about: '# not a heading', channels: [], commandSets: [], schedule: [] }) }));
    assert.deepEqual(bare, [{ type: 10, content: '## Maple\n\\# not a heading' }]);
    valid(streamerCard({ view: streamer({ name: '\u6b66'.repeat(60), about: '\u6b66'.repeat(300), schedule: Array.from({ length: 10 }, (_, i) => ({ start: '2027-01-01T19:00:00Z', title: 'x'.repeat(140), category: `y${i}` })) }) }));
});

test('in the page: one block in the head beside the plain tags, and none when there is no card', () => {
    const locals = { user: null, title: 'x', guild, pagination: { page: 1, totalPages: 1, total: 340, limit: 25 }, users: [row(1, '</script>Juniper')], error: null };
    const render = (discordCard) => engine.renderFile(path.join(views, 'public-leaderboard.ejs'), { ...locals, discordCard, _locals: {} });
    const html = render(board(locals.users));
    const head = html.slice(0, html.indexOf('</head>'));
    const blocks = [...head.matchAll(/<script id="discord:component-embed" type="application\/json">([^<]*)<\/script>/g)];
    assert.equal(blocks.length, 1);
    assert.match(valid(blocks[0][1])[2].content, /\\<\/script>Juniper/);
    assert.match(head, /<meta property="og:title" content="Maple Hollow leaderboard/);
    assert.doesNotMatch(render(null), /discord:component-embed/);
});

test('/lb/ gives the card what the page shows: the page that was linked, without whoever left or opted out', async (t) => {
    const db = miniDb({ level_config: [{ guild_id: G, enabled: 1 }] });
    const optedOut = new Set();   // what the shared clause leaves out, when the page uses it
    db.on(/FROM user_levels/, (sql) => Array.from({ length: 30 }, (_, i) => ({ user_id: String(300000000000000000n + BigInt(i)), xp: 5, level: 60 - i }))
        .filter((r) => !(sql.includes(mayBeNamedClause()) && optedOut.has(r.user_id))));
    pool.execute = db.execute; pool.query = db.query;
    const here = new Map(Array.from({ length: 30 }, (_, i) => [String(300000000000000000n + BigInt(i)), i]).filter(([, i]) => i !== 1).map(([id, i]) => [id, { displayName: `Member ${i}`, user: { id, username: `m${i}`, avatar: null } }]));
    globalThis.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, { ...guild, memberCount: here.size, members: { cache: here } }]]) } }) };
    const app = express();
    app.use((_req, res, next) => { res.render = (_view, locals) => res.json({ card: locals.discordCard ?? null }); next(); }, levelBoard);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => server.close());
    const open = async (q = '') => (await (await fetch(`http://127.0.0.1:${server.address().port}/lb/${G}${q}`)).json()).card;
    const names = (card) => [...valid(card)[2].content.matchAll(/(\d+)\. \*\*(Member \d+)/g)].map((m) => `${m[1]} ${m[2]}`);
    assert.deepEqual(names(await open()), ['1 Member 0', '2 Member 2', '3 Member 3', '4 Member 4', '5 Member 5'], 'Member 1 left');
    optedOut.add('300000000000000002');
    assert.deepEqual(names(await open()), ['1 Member 0', '2 Member 3', '3 Member 4', '4 Member 5', '5 Member 6'], 'Member 2 opted out');
    optedOut.clear();
    const two = await open('?page=2');
    assert.deepEqual(names(two), ['26 Member 26', '27 Member 27', '28 Member 28', '29 Member 29']);
    assert.match(two, /lb\/100000000000000001\?page=2/);
    db.tables.level_config[0].enabled = 0;
    assert.equal(await open(), null, 'levels are off: the plain preview');
});
