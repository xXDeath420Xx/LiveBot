import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    commitToItem, draftBody, bodyToHtml, updateMessage, parseGitLog, clip, scopeLabel, syncShippedCommits,
    BODY_MAX, TITLE_MAX,
} from '../core/cf-updates.js';

/*
 * CertiFried updates (core/cf-updates.js, migration 559): drafts from shipped commits, published only by the owner,
 * sent only to servers that picked a channel, never pinging anyone.
 */

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');

test('feat and fix commits become lines; team-only work does not', () => {
    assert.deepEqual(commitToItem('feat(logging): a channel per log action'), { kind: 'new', text: 'Logging: a channel per log action' });
    assert.deepEqual(commitToItem('fix(stream-music): loop playlists in order'), { kind: 'fixed', text: 'Stream music: loop playlists in order' });
    assert.deepEqual(commitToItem('feat: a new thing'), { kind: 'new', text: 'A new thing' });
    for (const s of ['test(ci): run a file', 'chore(studio): 0.2.36', 'fix(ci): list a test', 'feat(studio): voice tab',
        'ci: re-run CI', 'Fix batch A: several things', 'docs: readme', 'fix(pages-kit): fixture', '']) {
        assert.equal(commitToItem(s), null, s);
    }
});

test('register and migration references are taken out of the line', () => {
    assert.equal(commitToItem('feat(automod): filtered words can warn (H-880)').text, 'Automod: filtered words can warn');
    assert.equal(commitToItem('feat(welcome): reminder DM (migration 551)').text, 'Welcome: reminder DM');
    assert.equal(commitToItem('fix(cah): restarts keep the lobby (H-852, H-853, H-854)').text, 'Cah: restarts keep the lobby');
    assert.equal(scopeLabel('reaction-roles'), 'Reaction roles');
});

test('a draft groups new things before fixes and drops repeats', () => {
    const body = draftBody([
        'fix(giveaways): a redraw sorts after the win before it',
        'feat(logging): a channel per log action',
        'feat(logging): a channel per log action',
        'test(kit): snapshot',
    ]);
    assert.equal(body, '**New**\n- Logging: a channel per log action\n\n**Fixed**\n- Giveaways: a redraw sorts after the win before it');
    assert.equal(draftBody([]), '');
    const long = draftBody(Array.from({ length: 400 }, (_, i) => `feat(x): item number ${i} with some words to fill it up`));
    assert.ok(long.length <= BODY_MAX && long.endsWith('…'));
});

test('the changelog view of a body cannot carry markup of its own', () => {
    const html = bodyToHtml('**New**\n- <img src=x onerror=alert(1)> & "quotes"\n\nA <b>line</b>');
    assert.doesNotMatch(html, /<img|<b>/);
    assert.match(html, /<strong>New<\/strong>/);
    assert.match(html, /<ul><li>&lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;quotes&quot;<\/li><\/ul>/);
    assert.match(html, /<p>A &lt;b&gt;line&lt;\/b&gt;<\/p>/);
});

test('every post is an embed within Discord limits that pings nobody', () => {
    const m = updateMessage({ id: 7, kind: 'major', title: 'x'.repeat(400), body: 'y'.repeat(5000), published_at: '2026-12-25T12:00:00Z' }, { siteUrl: 'https://example.test/' });
    assert.deepEqual(m.allowed_mentions, { parse: [] });
    assert.equal(m.content, undefined, 'no message content, so no @everyone or role text can ping');
    const e = m.embeds[0];
    assert.ok(e.title.length <= TITLE_MAX && e.description.length <= BODY_MAX);
    assert.equal(e.url, 'https://example.test/changelog#u7');
    assert.equal(e.author.name, 'Major update');
    assert.equal(updateMessage({ id: 1, kind: 'roundup', title: 't', body: 'b' }).embeds[0].author, undefined);
    assert.equal(clip('abc', 10), 'abc');
});

test('git log output is read oldest first', () => {
    const a = 'a'.repeat(40), b = 'b'.repeat(40);
    const out = `${b}\x1ffeat(x): second\x1f2026-12-25T10:00:00+00:00\n${a}\x1ffix(y): first\x1f2026-12-24T10:00:00+00:00\nnot a line\n`;
    assert.deepEqual(parseGitLog(out).map(c => c.sha), [a, b]);
});

test('a sync files only new, member-facing commits into one draft', async () => {
    const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40);
    const log = `${c}\x1ftest(ci): x\x1f2026-12-25T11:00:00Z\n${b}\x1ffeat(x): new one\x1f2026-12-25T10:00:00Z\n${a}\x1ffix(y): old one\x1f2026-12-24T10:00:00Z\n`;
    const calls = [];
    const pool = {
        async query(sql, params) {
            calls.push([sql.replace(/\s+/g, ' ').trim(), params]);
            if (/SELECT sha FROM cf_update_commits/.test(sql)) return [[{ sha: a }]];
            if (/SELECT id FROM cf_updates WHERE status = 'draft'/.test(sql)) return [[{ id: 3 }]];
            if (/SELECT body_edited/.test(sql)) return [[{ body_edited: 0 }]];
            if (/SELECT subject FROM cf_update_commits/.test(sql)) return [[{ subject: 'fix(y): old one' }, { subject: 'feat(x): new one' }]];
            return [{ affectedRows: 1 }];
        },
    };
    const r = await syncShippedCommits(pool, { readLog: async () => log });
    assert.deepEqual(r, { added: 1, draftId: 3 });
    const inserts = calls.filter(([s]) => s.startsWith('INSERT IGNORE INTO cf_update_commits'));
    assert.equal(inserts.length, 1);
    assert.equal(inserts[0][1][0], b, 'only the commit not seen before, and not the CI one');
    const upd = calls.find(([s]) => s.startsWith('UPDATE cf_updates SET body'));
    assert.match(upd[1][0], /\*\*New\*\*\n- X: new one/);
});

test('servers are off by default and only the owner publishes', () => {
    const mig = read('../migrations/559_cf_updates.js');
    assert.match(mig, /ADD COLUMN cf_updates_channel_id VARCHAR\(20\) NULL DEFAULT NULL/);
    assert.doesNotMatch(mig, /UPDATE guilds SET cf_updates_channel_id/);
    const route = read('../dashboard/routes/cf-updates.js');
    const routes = route.match(/router\.(get|post)\([^\n]+/g);
    assert.ok(routes.length >= 6);
    for (const r of routes) assert.match(r, /checkAuth, checkSuperAdmin/, r);
    const core = read('../core/cf-updates.js');
    assert.match(core, /cf_updates_channel_id IS NOT NULL/);
    assert.match(core, /String\(channel\?\.guild_id\) !== String\(guildId\)/, 'a channel must belong to the server it is posted for');
    assert.match(core, /SET status = 'published'[^"]*WHERE id = \? AND status = 'draft'"/, 'publishing claims the draft first, so it cannot post twice');
});

test('the Core page saves the updates channel only when its section is sent', () => {
    const server = read('../dashboard/server.js');
    const handler = server.slice(server.indexOf("app.post('/manage/:guildId/update-core-settings'"));
    const save = handler.slice(0, handler.indexOf('res.redirect(`/manage/${guildId}?page=core&success=updated`)'));
    assert.match(save, /req\.body\.cf_updates_form === '1'/);
    const view = read('../dashboard/views/partials/manage/core.ejs');
    assert.match(view, /name="cf_updates_form" value="1"/);
    assert.match(view, /name="cf_updates_channel_id"/);
    assert.match(view, /empty: 'Off'/);
});
