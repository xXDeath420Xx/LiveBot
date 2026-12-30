import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Collection } from 'discord.js';
import { stringsOf } from './fixtures/js-strings.js';

/*
 * Every command a text names ("use `/level role-reward`") exists: a command that was moved or renamed must not live on
 * in replies, pages and guides. Reads the texts of the source files and looks each "/word word" up in the real command
 * list (core/universal-commands.js, core/command-mounts.js: slash paths, typed forms, short forms and groups).
 * No database, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // some command modules need one to load
const { buildIndex, listCommandPaths, deployInfo, resolve } = await import('../core/universal-commands.js');
const { SHORTCUTS } = await import('../core/guild-shortcuts.js');
const { MOUNTS, slashPath } = await import('../core/command-mounts.js');
const { FEATURES } = await import('../core/takeover-bots.js');
const { default: pool } = await import('../utils/db.js');
test.after(() => pool.end().catch(() => {}));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const filesIn = (dir, ext) => fs.readdirSync(path.join(root, dir), { withFileTypes: true })
    .flatMap(e => (e.isDirectory() ? filesIn(`${dir}/${e.name}`, ext) : e.name.endsWith(ext) ? [`${dir}/${e.name}`] : []));

const commands = new Collection();
for (const folder of fs.readdirSync(path.join(root, 'commands'))) {
    if (!fs.statSync(path.join(root, 'commands', folder)).isDirectory()) continue;
    for (const f of fs.readdirSync(path.join(root, 'commands', folder)).filter(x => x.endsWith('.js'))) {
        const c = (await import(`../commands/${folder}/${f}`)).default;
        if (c?.data && c.execute) commands.set(c.data.name, c);
    }
}
buildIndex({ commands });

const leaves = new Set([...listCommandPaths().map(p => p.path), ...deployInfo().slashOf.values(), ...Object.keys(SHORTCUTS)]);
// A short form (`/tree`) that has subcommands is a group, not a whole command: `/tree setup` is only right if it exists.
for (const name of Object.keys(SHORTCUTS)) if ([...leaves].some((l) => l.startsWith(`${name} `))) leaves.delete(name);
const groups = new Set();
for (const leaf of leaves) { const w = leaf.split(' '); for (let n = 1; n < w.length; n++) groups.add(w.slice(0, n).join(' ')); }
const typed = (words) => { const hit = resolve(words); return Boolean(hit && (hit.entry || (hit.needsSub && !hit.unknown))); };

// Words that follow a command in a sentence ("the /owo game", "/grow reminder sends ..."), so they are not a subcommand.
const PROSE = new Set(('a again also and answer answers are as at but by command commands do does explains for from game games here if in is it leaves makes on or '
    + 'page publishes question reply replies send sends settings slash spawns takes the then to when which while with without works').split(' '));

/** Is this what somebody can run? Words after a whole command are its options; after a group only a sentence may go on. */
function exists(words) {
    for (let n = words.length; n > 0; n--) {
        const head = words.slice(0, n);
        const name = head.join(' ');
        if (leaves.has(name)) return true;
        if ((groups.has(name) || typed(head)) && (n === words.length || PROSE.has(words[n]))) return true;
    }
    return false;
}

// A path of the site or of an API goes on with "/", "?", "#" or a value; a command never does.
const MENTION = /(^|[\s"'`(*>])\/([a-z][a-z0-9-]*(?: [a-z0-9][a-z0-9-]*)*)(?![\w/=<{#\u0000-]|[.?]\w|\?\u0000)/g;
// Not commands of ours: pages of the site, an address in an error text, a placeholder, the tone tags of the commands guide, DISBOARD's /bump.
const OTHER = new Set(['changelog', 'dashboard', 'status', 'users', 'info', 'command', 's', 'j', 'bump']);
// In the list only while the service behind it answers us; its own replies name it either way.
const COMES_AND_GOES = /^music lastfm\b/;

/**
 * `logs-setup` is listed under /manage: where the / menu has a command that moved into another one, or null for the rest.
 * A short form that comes with its feature (/words) is in the menu wherever that feature is on, like /birthday.
 */
function movedTo(name) {
    if (!MOUNTS[name] || MOUNTS[name].drop || SHORTCUTS[name]?.feature) return null;
    const slash = [...deployInfo().slashOf].find(([p]) => p === name || p.startsWith(`${name} `))?.[1];
    return slash && slash.split(' ')[0] !== name ? slashPath(name) : null;
}

function unknownIn(text) {
    const bad = [];
    for (const m of text.matchAll(MENTION)) {
        if (text.slice(0, m.index + m[1].length).endsWith('](')) continue;   // a Markdown link to a page
        const words = m[2].split(' ');
        if (movedTo(words[0])) { bad.push(`/${m[2]} is listed as /${movedTo(words[0])}`); continue; }
        if (!OTHER.has(words[0]) && !COMES_AND_GOES.test(m[2]) && !exists(words)) bad.push(`/${m[2]}`);
    }
    return bad;
}

/** The texts of one script that people can see: not a log line, and not a bare path such as a route or an API address. */
function textsOf(file) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const lines = source.split('\n');
    return stringsOf(source)
        .map(({ line, text }) => ({ line, text: text.replace(/<(script|style)\b[\s\S]*?(?:<\/\1>|$)/gi, '') }))
        .filter(({ line, text }) => text.includes('/') && !/^\/[\w*-]+\/?$/.test(text)
            && !/^\s*\[[A-Z]/.test(text) && !/\b(?:logger|log|console)\??\.\w+\??\.?\(/.test(lines[line - 1]));
}

test('the scan knows a real command from one that does not exist', () => {
    for (const ok of ['Use `/level role-reward` now', 'run /manage logs-setup preview', '`/joke`', 'the /owo game', '/cc run name:rules', '/words add word:pizza', '**/music play** a song', '/birthday']) {
        assert.deepEqual(unknownIn(ok), [], ok);
    }
    for (const old of ['`/social twitter add`', 'Run /grow tip again', '/level rewards', 'see /erase status', 'then /kofi setup', '/tree setup 193 carries it', 'use /systems logging to pick', '• `/admin support` - Support tickets']) {
        assert.equal(unknownIn(old).length, 1, old);
    }
    const found = stringsOf('// `/old one`\nconst a = /["\'`]/.test(b) ? \'/x\' : `see ${c ? "/y" : `/z`} \\`/w\\``; /* "/v" */').map(s => s.text);
    assert.deepEqual(found, ['/x', '/y', '/z', 'see \u0000 `/w`'], 'comments and code are not texts');
});

test('every command named in a reply, a page text or a guide exists', () => {
    const dirs = ['commands', 'core', 'interactions', 'handlers', 'events', 'jobs', 'utils', 'dashboard/content/guides', 'dashboard/routes', 'dashboard/services'];
    const bad = [];
    for (const file of dirs.flatMap(d => filesIn(d, '.js'))) {
        if (file.startsWith('core/stream-bot/')) continue;        // the channel bot's chat commands and platform APIs
        if (file === 'dashboard/services/changelog.js') continue;   // tells what used to be there
        for (const { line, text } of textsOf(file)) bad.push(...unknownIn(text).map(c => `${file}:${line} ${c}`));
    }
    assert.deepEqual(bad, []);
});

test('every command named on a manage page exists', () => {
    const bad = [];
    for (const file of filesIn('dashboard/views/partials/manage', '.ejs')) {
        const html = fs.readFileSync(path.join(root, file), 'utf8').replace(/<%#[\s\S]*?%>/g, '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
        // Shown as a command: alone in its own element (<code>/level rank</code>).
        for (const m of html.matchAll(/(?<!%)>\s*(\/[a-z][a-z0-9 -]*[a-z0-9])[^<>]*</g)) bad.push(...unknownIn(m[1]).map(c => `${file} ${c}`));
    }
    assert.deepEqual(bad, []);
});

test('"Replace other bots" names our commands as the / menu lists them', () => {
    const named = Object.values(FEATURES).flatMap((f) => [...f.replacement.matchAll(/(?:^|[\s(,])\/([a-z][a-z0-9-]*)/g)].map((m) => m[1]));
    assert.ok(named.includes('manage') && named.includes('creator'));
    assert.deepEqual(named.filter(movedTo), []);
});
