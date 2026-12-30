import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import * as demo from '../scripts/site-shots/demo-data.mjs';
import { vodNotice } from '../core/stream-bot/community/media.js';
import { gamesWithDefaults, mediaWithDefaults, ttsWithDefaults, HEIST_TARGETS, HEIST_LABEL, APPROVAL, APPROVAL_LABEL, LIMITS } from '../core/stream-bot/community/settings.js';
import { commandDrafts } from '../core/stream-bot/community/seed.js';
import { DELIVERY_LABEL, REDEMPTION_LABEL } from '../core/stream-bot/community/shop.js';

/*
 * The Community tab (dashboard/routes/stream-bot-community.js, views/stream-bot/community*.ejs, mediashare-overlay.ejs,
 * public/js/stream-bot-community.js, public/js/stream-bot-mediashare.js) with invented Maple Hollow data:
 *   render   Dark, Light and Sand: the overview, games, store, quotes and media pages; one h1; the Stream bot tabs with Community
 *            current and the Community sub-navigation; every label points at a control; ids unique; not-migrated states
 *   copy     sentence case headings, no emoji, nothing about buying points with money
 *   safety   page JSON cannot close its <script>; scripts set text with textContent and never innerHTML; the OBS page loads
 *            nothing from outside CertiFried except the muted YouTube player, and never unmutes it
 *   routes   pages and API need a session, literal paths before /:param, server.js mounts the router after the overlay routes,
 *            the OBS page is GET only (so it needs no CSRF exemption), the tab is listed
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
const common = (theme) => ({
    user: demo.user, uiTheme: theme, uiStyle: 'cards', uiDensity: 'comfortable',
    userPrefs: { pinnedPages: [], recentPages: [], siteStyle: 'cards', theme, dashboardLayout: 'grid', density: 'comfortable' },
    csrfToken: 'stream-bot-test', clientId: demo.BOT_ID,
});
const render = (template, locals, theme = 'dark') => engine.renderFile(path.join(views, `${template}.ejs`), { ...common(theme), ...locals, settings: locals.settings ?? {}, _locals: {} });
const cmds = (group, made = 0) => commandDrafts(group).map((d, i) => ({ name: d.name, command: d.trigger_config.match.text.trim(), id: i < made ? 700 + i : null, enabled: false }));
const when = new Date('2026-11-20T19:30:00Z');

const PAGES = {
    overview: ['stream-bot/community', { active: 'community', section: 'overview', ready: true, counts: { items: 3, quotes: { total: 12, off: 2 }, media: 1 }, currency: 'leaves', gamesOn: ['slots', 'heist'], mediaOpen: true }],
    games: ['stream-bot/community-games', { active: 'community', section: 'games', ready: true, pointsReady: true, settings: gamesWithDefaults({ slots: { enabled: true } }), tablesReady: true,
        heistTargets: HEIST_TARGETS.map((k) => ({ value: k, label: HEIST_LABEL[k] })), limits: LIMITS, currency: 'leaves', commands: cmds('games', 4),
        live: { lineup: { open: true, liveSize: 2, requireNote: true, token: 'twitch:1',
            playing: [{ key: 'twitch:1', name: 'MapleFan_88', platform: 'twitch', sub: true, note: 'Maple#1', at: when.toISOString() }],
            list: [{ key: 'kick:2', name: 'Pip', platform: 'kick', sub: false, note: '', at: when.toISOString() }] },
            panel: { status: 'gone', error: 'The panel message was deleted in Discord.', guildId: null, channelId: null },
            raffle: { cost: 10, winners: 1, maxTickets: 10, entries: 2, tickets: 5, names: [] }, heist: null } }],
    store: ['stream-bot/community-store', { active: 'community', section: 'store', ready: true, currency: 'leaves',
        items: [{ id: 1, name: 'Hydrate', description: 'Drink some water', cost: 500, stock: 3, perUserLimit: 1, limitWindow: 'day', cooldownSec: 60, automationId: 9, enabled: true }, { id: 2, name: 'Free hug', description: '', cost: 0, stock: null, perUserLimit: null, limitWindow: 'day', cooldownSec: 0, automationId: null, enabled: false }],
        redemptions: [{ id: 5, itemName: 'Hydrate', platform: 'twitch', viewerName: 'Wren_Reads', cost: 500, status: 'done', createdAt: when }, { id: 4, itemName: 'Hydrate', platform: 'kick', viewerName: 'Pip', cost: 500, status: 'refunded', createdAt: when }],
        automations: [{ id: 9, name: 'Store: hydrate text', enabled: false }], windows: [{ value: 'day', label: 'in 24 hours' }, { value: 'ever', label: 'ever' }], commands: cmds('store'), delivery: DELIVERY_LABEL, states: REDEMPTION_LABEL }],
    quotes: ['stream-bot/community-quotes', { active: 'community', section: 'quotes', ready: true, q: '',
        quotes: [{ id: 1, number: 1, text: 'one more try </script><b>x</b>', saidBy: 'MapleFan_88', game: 'Celeste', enabled: true, importedFrom: null, line: '' }, { id: 2, number: 2, text: 'the floor is lava', saidBy: 'Wren_Reads', game: 'Minecraft', enabled: false, importedFrom: 'firebot', line: '' }],
        counts: { total: 2, off: 1 }, commands: cmds('quotes', 3) }],
    media: ['stream-bot/community-media', { active: 'community', section: 'media', ready: true, running: true, media: mediaWithDefaults({ open: true }), tts: ttsWithDefaults({ words: ['noob*'] }),
        approval: APPROVAL.map((k) => ({ value: k, label: APPROVAL_LABEL[k] })), voices: [{ value: 'ryan', label: 'Ryan (medium, male) · US English' }, { value: 'alan', label: 'Alan (medium, male) · British English' }], builtIn: 33, limits: LIMITS,
        pageUrl: 'https://certifriedmultitool.com/stream/bot/overlay/mediashare/sbs_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', status: { pages: 1, previews: 0, gate: { vodSafe: false, reason: 'Studio is not connected.' } }, vod: vodNotice({ musicRunning: true, gate: { vodSafe: false, reason: 'Studio is not connected.' } }),
        queue: [{ id: 3, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Cat video', channel: 'Cats Ltd', viewerName: 'MapleFan_88', durationMs: 95_000, status: 'pending' }, { id: 4, url: 'https://www.youtube.com/watch?v=abcdefghijk', title: 'Dog video', channel: '', viewerName: 'Pip', durationMs: 61_000, status: 'playing' }],
        history: [{ title: 'Old one', url: 'https://www.youtube.com/watch?v=zzzzzzzzzzz', viewerName: 'Wren_Reads', status: 'played' }],
        commands: cmds('media'), ttsCommands: cmds('tts'), currency: 'leaves' }],
};

function checkPage(html, label, section) {
    const h1 = html.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/g) || [];
    assert.equal(h1.length, 1, `${label}: one h1`);
    assert.ok(html.includes('<nav class="sb-tabs" aria-label="Stream bot">'), `${label}: tabs`);
    assert.match(html, /href="\/stream\/bot\/community" aria-current="page">Community</, `${label}: Community is the current tab`);
    assert.ok(html.includes('<nav class="sbc-subnav" aria-label="Community">'), `${label}: sub-navigation`);
    if (section !== 'overview') assert.match(html, new RegExp(`href="/stream/bot/community/${section}" aria-current="page"`), `${label}: its sub-page is current`);
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), [], `${label}: ids are unique`);
    for (const m of html.matchAll(/<label\b[^>]*\bfor="([^"]+)"/g)) assert.ok(ids.includes(m[1]), `${label}: label for="${m[1]}" has a control`);
    for (const m of html.matchAll(/<h[12]\b[^>]*>([^<]+)</g)) {
        const t = m[1].trim();
        assert.ok(!/ [A-Z][a-z]+ [A-Z][a-z]/.test(t.replace(/CertiFried [A-Z][a-z]+( [A-Z][a-z]+)?|Media Share|Stream bot/g, '')), `${label}: "${t}" is sentence case`);
    }
    assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(html), `${label}: no emoji`);
    assert.ok(!/(buy|purchase)\s+(points|leaves)/i.test(html), `${label}: never sells points`);
    const data = html.match(/<script type="application\/json" id="sbc-data">([\s\S]*?)<\/script>/);
    if (data) assert.doesNotThrow(() => JSON.parse(data[1]), `${label}: page JSON parses`);
}

test('every Community page renders in Dark, Light and Sand', () => {
    for (const [section, [template, locals]] of Object.entries(PAGES)) {
        for (const theme of ['dark', 'light', 'sand']) {
            const html = render(template, locals, theme);
            assert.match(html, new RegExp(`<html data-theme="${theme}"`));
            checkPage(html, `${section}/${theme}`, section);
        }
    }
    const games = render(...PAGES.games);
    assert.match(games, /id="sbc-slots-on" checked/);
    assert.match(games, /<option value="easy" selected>Corner Store<\/option>/);
    assert.match(games, /<code>!slots<\/code>[\s\S]*?<span class="cf-cell-muted">Not added/, 'commands not added yet are listed');
    // Added commands get an on/off switch each, and the table gets Turn all on / Turn all off (stream-bot-command-toggles.js).
    assert.match(games, /<input type="checkbox" class="cf-switch" role="switch" id="sbc-cmd-games-on-700" data-cmd-toggle="700" aria-label="![a-z]+ on">/, 'an added command has a switch, off');
    assert.match(games, /data-cmd-all="on" data-group="games">Turn all on</);
    assert.match(games, /data-cmd-all="off" data-group="games">Turn all off</);
    assert.match(games, /<script src="\/js\/stream-bot-command-toggles\.js(\?[^"]*)?" defer><\/script>/);
    assert.ok(!/data-cmd-toggle="70[4-9]"/.test(games), 'a command not added yet has no switch');
    assert.ok(!/data-cmd-all=/.test(render(...PAGES.media).split('Let chat use it')[0]), 'no Turn all buttons when none are added');
    const store = render(...PAGES.store);
    assert.match(store, /<a href="\/stream\/bot\/automations\/9">Store: hydrate text<\/a>/);
    assert.match(store, /data-refund="5"/);
    assert.ok(!/data-refund="4"/.test(store), 'a refunded one has no button');
    const quotes = render(...PAGES.quotes);
    assert.ok(!quotes.includes('</script><b>x</b>'), 'quote text is escaped');
    assert.match(quotes, /1 quote is switched off/);
    assert.match(quotes, /Imported from Firebot/);
    const media = render(...PAGES.media);
    assert.match(media, /VOD protection is off, so videos wait: Studio is not connected\./);
    assert.match(media, /data-media="approve" data-id="3"/);
    assert.match(media, /data-media="remove" data-id="4">Skip</);
    assert.match(media, /value="sbs_A{32}"|mediashare\/sbs_A{32}/);
    assert.match(media, /<textarea id="sbc-tts-words"[^>]*>noob\*<\/textarea>/);
});

test('not-migrated states say when things start', () => {
    assert.match(render('stream-bot/community', { ...PAGES.overview[1], ready: false, counts: null }), /start after the next CertiFried update/);
    assert.match(render('stream-bot/community-store', { ...PAGES.store[1], ready: false, items: [], redemptions: [] }), /The store starts after the next CertiFried update/);
    assert.match(render('stream-bot/community-quotes', { ...PAGES.quotes[1], ready: false, quotes: [], counts: { total: 0, off: 0 } }), /Quotes start after the next CertiFried update/);
    assert.match(render('stream-bot/community-media', { ...PAGES.media[1], ready: false, running: false, media: null, tts: null, pageUrl: null, status: null, queue: [], history: [] }), /start after the next CertiFried update/);
    assert.match(render('stream-bot/community-games', { ...PAGES.games[1], ready: false, live: null }), /Chat games start after the next CertiFried update/);
});

test('the OBS page: muted video only from youtube-nocookie, speech from this server, text set safely', () => {
    const html = render('stream-bot/mediashare-overlay', { preview: false });
    assert.match(html, /<title>CertiFried Media Share<\/title>/);
    assert.match(html, /<meta name="referrer" content="no-referrer">/);
    assert.ok(!/https?:\/\//.test(html), 'the page itself loads nothing from outside');
    const js = read('dashboard/public/js/stream-bot-mediashare.js');
    const hosts = [...js.matchAll(/https:\/\/([a-z0-9.-]+)/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(hosts)], ['www.youtube-nocookie.com']);
    assert.match(js, /mute=1/);
    assert.ok(!/unMute|mute=0|setVolume/.test(js), 'never unmutes a video');
    assert.ok(!/innerHTML|insertAdjacentHTML/.test(js));
    const cjs = read('dashboard/public/js/stream-bot-community.js');
    assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(cjs), 'the dashboard script builds no markup from strings');
    for (const f of ['dashboard/public/css/stream-bot-community.css']) assert.ok(!/#[0-9a-f]{3,6}\b/i.test(read(f)), `${f}: colours from the theme tokens only`);
});

test('routes: session on pages and API, literal paths first, mounted after the overlay routes, the OBS page GET only, the tab listed', () => {
    const src = read('dashboard/routes/stream-bot-community.js');
    for (const m of src.matchAll(/router\.(get|post|put|delete)\('([^']+)', ([a-zA-Z]+)/g)) {
        const [, method, p, first] = m;
        if (p.startsWith('/stream/bot/overlay/')) { assert.equal(method, 'get', `${p} is GET only`); continue; }
        assert.ok(first === 'needPage' || first === 'needApi', `${method} ${p} needs a session`);
    }
    const order = [...src.matchAll(/router\.\w+\('([^']+)'/g)].map((m) => m[1]);
    assert.ok(order.indexOf('/stream/bot/api/community/quotes/enable-imported') < order.indexOf('/stream/bot/api/community/quotes/:id'), 'literal before /:id');
    const server = read('dashboard/server.js');
    assert.ok(server.indexOf("import('./routes/stream-bot-overlays.js')") < server.indexOf("import('./routes/stream-bot-community.js')"), 'after the overlay routes');
    assert.ok(!server.includes("'/stream/bot/overlay/mediashare/'"), 'no CSRF exemption needed');
    assert.match(read('dashboard/views/stream-bot/_tabs.ejs'), /\['community', '\/stream\/bot\/community', 'Community'\]/);
    assert.match(read('core/stream-bot/index.js'), /attachCommunity\(box\)/);
});

test('line-up API: keyed actions through the serialised apply; the panel server must be one the user manages', () => {
    const src = read('dashboard/routes/stream-bot-community.js');
    for (const p of ["'/stream/bot/api/community/lineup/panel'"]) assert.ok(src.includes(`router.get(${p}`) && src.includes(`router.post(${p}`) && src.includes(`router.delete(${p}`));
    assert.match(src, /await managesNow\(req\.user, guildId\)/, 'the panel server must be one the user manages and CertiFried is in');
    assert.match(src, /postableChannels\(/, 'the channel must be one CertiFried can post in');
    assert.match(src, /lineup\.apply\(profile, req\.body/, 'every line-up action goes through the serialised apply');
    assert.doesNotMatch(src, /Number\(req\.body\?\.index\)/, 'no list indexes from the page');
    assert.doesNotMatch(src, /L\.(next|remove|setOpen|clear)\(/, 'the old index based calls are gone');
    assert.match(read('dashboard/routes/stream-bot.js'), /from '\.\.\/services\/stream-bot-view\.js'[\s\S]*postableGuilds/);
    assert.doesNotMatch(read('dashboard/routes/stream-bot.js'), /^function postableGuilds|^const botIn/m, 'moved to the view service');
    // panel writes: 6 a minute per user, after the session check, literal paths only
    assert.match(src, /max: 6/);
    assert.match(src, /key.*u:\$\{/s);
    for (const m of src.matchAll(/router\.(post|delete)\('(\/stream\/bot\/api\/community\/lineup\/panel)', ([^)]*?)apiRoute/g)) {
        assert.match(m[3], /needApi,\s*panelLimiter/, `${m[1]} ${m[2]}: session, then the rate limit`);
    }
    const order = [...src.matchAll(/router\.\w+\('([^']+)'/g)].map((m) => m[1]);
    assert.ok(order.includes('/stream/bot/api/community/lineup/panel'));
    assert.ok(!order.some((p) => /lineup\/:/.test(p)), 'no new /:param on the line-up routes');
    assert.match(src, /import\('\.\.\/\.\.\/core\/stream-bot\/community\/lineup-panel\.js'\)|c\.panel/, 'the panel comes from the running community, not a new import');
});

test('postableGuilds / postableChannels: a streamer only gets servers they manage and CertiFried is in', async () => {
    const { postableGuilds, postableChannels } = await import('../dashboard/services/stream-bot-view.js');
    const G1 = '111111111111111111'; const G2 = '222222222222222222'; const G3 = '333333333333333333';
    const perms = (ok) => ({ has: () => ok });
    const mkChan = (id, name, type, pos, ok = true) => ({ id, name, type, rawPosition: pos, permissionsFor: () => perms(ok) });
    const guild = { members: { me: {} }, channels: { cache: new Map([
        ['1', mkChan('1', 'general', 0, 2)], ['2', mkChan('2', 'news', 5, 1)], ['3', mkChan('3', 'voice', 2, 0)],
        ['4', mkChan('4', 'secret', 0, 3, false)],
    ]) } };
    const had = globalThis.botManager;
    globalThis.botManager = { getClientForGuild: (id) => (id === G1 ? { guilds: { cache: new Map([[G1, guild]]) } } : id === G2 ? { guilds: { cache: new Map([[G2, {}]]) } } : null) };
    try {
        const user = { guilds: [
            { id: G1, name: 'Zed', owner: true }, { id: G2, name: 'Alpha', permissions: String(0x20) },
            { id: G3, name: 'Gamma', owner: true },                       // managed, but CertiFried is not in it
            { id: '444444444444444444', name: 'Plain', permissions: '0' }, // not managed
        ] };
        assert.deepEqual(postableGuilds(user).map((g) => g.id), [G2, G1], 'managed AND bot present, sorted by name');
        assert.deepEqual(postableChannels(G1).map((c) => c.id), ['2', '1'], 'text and announcement channels the bot can send in, in order');
        assert.deepEqual(postableChannels(G3), [], 'no bot, no channels');
    } finally { globalThis.botManager = had; }
});


test('line-up page: labelled controls, keyed buttons, the Discord panel picker, no markup built from strings', () => {
    const html = render(...PAGES.games);
    for (const id of ['sbc-lineup-size', 'sbc-lineup-note', 'sbc-add-name', 'sbc-add-note', 'sbc-panel-guild', 'sbc-panel-channel']) assert.match(html, new RegExp(`<label[^>]+for="${id}"`), `${id} has a label`);
    assert.match(html, /data-lineup="next"[^>]*>Take the next group</);
    assert.match(html, /data-lineup="rotate"[^>]*>Send the group to the back</);
    assert.match(html, /id="sbc-lineup-size"[^>]*value="4"/, 'players per group, from the saved settings');
    assert.match(html, /role="switch" id="sbc-lineup-note"/);
    assert.match(html, /Ask for a note when joining/);
    assert.match(html, /Viewers type it after !join, such as their in-game name\. Up to 80 characters\./);
    for (const id of ['sbc-lineup-playing', 'sbc-lineup-list']) assert.match(html, new RegExp(`<ol[^>]+id="${id}"`), `${id} is an ordered list`);
    assert.match(html, /<h2[^>]*>Discord panel</);
    assert.match(html, />Post the panel</);
    assert.match(html, />Remove the panel</);
    assert.match(html, /id="sbc-panel-state"[^>]*role="status"|role="status"[^>]*id="sbc-panel-state"/);
    assert.match(html, /<button[^>]*>Add</, 'the add button');
    assert.match(html, /Add someone/);
    const js = read('dashboard/public/js/stream-bot-community.js');
    assert.doesNotMatch(js, /innerHTML/);
    assert.match(js, /expect: /);
    assert.match(js, /visibilityState/);
    assert.match(js, /Move ' \+ p\.name \+ ' up/);
    assert.doesNotMatch(js, /\{ action: action, index: index \}/, 'the old index based call is gone');
});
