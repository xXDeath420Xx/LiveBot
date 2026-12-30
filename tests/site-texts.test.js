/* Texts on the site that once said something else than the code does (WEB-22, WEB-29, WEB-30): each is compared with the code or the page it describes. */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { xpForLevel } from '../core/xp-curve.js';
import { PAGE_HELP } from '../core/page-help.js';
import { buildManageNav } from '../core/manage-nav.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { getGuide } from '../dashboard/content/guides/index.js';
import contentRouter from '../dashboard/routes/features/content-management.js';
import { parseHTML } from 'linkedom';
import * as demo from '../scripts/site-shots/demo-data.mjs';
import { streamBotPages } from '../scripts/site-shots/stream-bot-demo.mjs';
import { renderView } from './fixtures/studio-page.js';
import { TIMINGS } from '../core/stream-bot/youtube/service.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const menuTitle = (page) => buildManageNav(FEATURE_SPECS).flatMap((s) => s.items || s.pages || []).find((i) => i.page === page)?.title;

test('the levels guide gives the cost of a level as the bot counts it', () => {
    const note = getGuide('levels').notes.find((n) => n.includes('L²'));
    const [, square, linear, base] = note.match(/(\d+) × L² \+ (\d+) × L \+ (\d+) XP/).map(Number);
    const [, first, second] = note.match(/(\d+) XP for level 1, then another (\d+) for level 2/).map(Number);
    assert.match(note, /^Reaching level L from the one before/);
    for (const level of [1, 2, 7, 40]) assert.equal(square * level * level + linear * level + base, xpForLevel(level), `level ${level}`);
    assert.deepEqual([first, second], [xpForLevel(1), xpForLevel(2)]);
});

test('the welcome guide names the switches as the page does', () => {
    const page = read('dashboard/views/partials/manage/welcome.ejs').replace(/&amp;/g, '&');
    const step = getGuide('welcome').steps.find((s) => /farewells/i.test(s.title));
    const names = [...step.text.join(' ').matchAll(/\*\*([A-Z][^*{]+)\*\*/g)].map((m) => m[1]);
    assert.ok(names.includes('Send a welcome DM'), names.join(', '));
    assert.ok(page.includes('>Send a welcome DM<'));
});

test('the command list names the page for aliases as the menu does', () => {
    const title = menuTitle('command-center');
    assert.equal(title, 'Prefixes and aliases');
    const list = read('dashboard/views/commands-catalog.ejs');
    assert.equal(list.split(`dashboard's ${title} page`).length, 3, 'in the introduction and under each command');
    for (const f of ['dashboard/views/commands-catalog.ejs', 'core/takeover-manager.js']) assert.doesNotMatch(read(f).replace(/^\s*(\*|\/\/).*$/gm, ''), /Command Center/, f);
    assert.equal(menuTitle('custom-commands'), 'Custom commands');
});

test('the help of the Embed theme page says where the footer goes', () => {
    assert.match(PAGE_HELP.theme.help, /footer goes under the bot's replies to commands/);
    assert.match(read('core/universal-commands.js'), /themeReplies\(ctx\);/);
});

test('wherever the public pages say what the stream bot is for, YouTube is named with Twitch and Kick', () => {
    const pages = ['docs-tailwind', 'landing-chooser', 'studio-overview', 'studio-how-it-works', 'terms-tailwind', 'eula-tailwind', 'stream-bot/_head'].map((v) => `dashboard/views/${v}.ejs`);
    for (const f of [...pages, 'dashboard/content/guides/studio.js']) {
        const text = read(f).split('id="changelog"')[0];
        assert.doesNotMatch(text, /(stream bot (?:for|with)|[Aa]utomations on|listens to|Listening to|Hears|link)( your)?( own)? Twitch(?: and| or|,) Kick(?!,? (and|or) YouTube|, YouTube)/, f);
    }
    for (const f of pages.slice(0, 6)) assert.match(read(f), /Twitch, Kick(?: and| or|,) YouTube/, f);
    assert.match(read('dashboard/views/studio-how-it-works.ejs'), /<td>Chat replies and timers<\/td>[^\n]*on YouTube from your own channel<\/td>/);
});

test('the Terms list what is there: no OwO integration, no Twitch panel before it is out', () => {
    const terms = read('dashboard/views/terms-tailwind.ejs').split('id="changelog"')[0];
    assert.doesNotMatch(terms, /OwO integration|in a Twitch panel extension/);
    const out = /panel extension is not released yet/.test(JSON.stringify(getGuide('greenhouse')));
    for (const f of ['terms-tailwind', 'privacy-tailwind']) assert.equal(/<strong>Twitch panel<\/strong> \(not released yet\)/.test(read(`dashboard/views/${f}.ejs`)), out, `${f} and the guide agree`);
});

test('the home page does not promise that every feature is on the dashboard', () => {
    assert.match(read('dashboard/views/landing-chooser.ejs'), /Almost every feature can be set up from the dashboard; a few have only commands\./);
});

test('nothing is left of what can never work: the Auto memes page (Reddit is closed to bots) and settings switches that are not on the page', () => {
    assert.equal(menuTitle('automemes'), undefined);
    assert.equal(PAGE_HELP.automemes, undefined);
    assert.deepEqual(contentRouter.stack.map((l) => l.route?.path).filter((p) => /meme/.test(p || '')), []);
    assert.doesNotMatch(read('dashboard/views/manage-tailwind.ejs'), /automemes/);
    const settings = read('dashboard/views/settings-tailwind.ejs');
    const wanted = [...settings.matchAll(/\['(\w+)'(?:, '\w+')*\]\.forEach\(id => \{\s*const toggle/g)];
    assert.deepEqual(wanted, []);
    assert.doesNotMatch(settings, /not wired|not saved yet/);
});

test('the home page and the stream bot pages say of YouTube what the stream bot does there', async () => {
    const home = parseHTML(renderView('landing-chooser', { discordHref: '/auth/discord', kickHref: '/kick-defender' })).document;
    const card = home.querySelector('a.card[href="/stream/bot"]');
    for (const text of [home.title, home.querySelector('h1').textContent, card.querySelector('p').textContent]) assert.match(text, /Twitch, Kick and YouTube/);
    assert.doesNotMatch(`${card.querySelector('.badge').textContent} ${card.querySelector('h2').textContent}`, /Twitch/);
    // points and the ready-made commands are not for YouTube, so the card does not promise them there
    assert.match(card.querySelector('p').textContent, /chat commands, loyalty points and song requests on Twitch and Kick,/);
    const guide = getGuide('stream-bot').steps.flatMap((s) => s.text).join('\n');
    assert.ok(guide.includes(`On YouTube they are up to ${TIMINGS.verifyMs / 60_000} minutes old, and there is no category.`));
    assert.match(guide, /and Chat \(Twitch and Kick chat, and YouTube when it is linked\)/);
    const { template, locals } = (await streamBotPages(demo, { root }))['stream-bot-timers'];
    const live = (youtube) => parseHTML(renderView(template, { ...locals, youtube })).document.getElementById('sb-t-live-desc').textContent;
    assert.match(live({ dailyUnits: 10_000, sendUnits: 20, chatMax: 200 }), /On YouTube a timer only ever posts during a broadcast\.$/);
    assert.doesNotMatch(live(null), /YouTube/);
});
