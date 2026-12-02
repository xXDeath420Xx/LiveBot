/*
 * Bot appearance page, "Profile in this server": the section renders (with and without a loaded profile), escapes what
 * it shows, uses theme tokens only, and keeps the existing form's field names. DB-free.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');

function render(locals) {
    const engine = createViewEngine({ viewsDir: views, cache: false });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-profile-page-'));
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/appearance'))}) %>`);
        return engine.renderFile(file, locals);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const guild = { id: '999000000000000621', name: 'Test', members: { me: null } };

test('the section is on the page with its fields, counter, preview card and save button, before any profile is loaded', () => {
    const html = render({ guild, settings: {}, customBotInfo: null });
    assert.match(html, /id="ap-sprof-title">Profile in this server</);
    for (const id of ['apSpAvatar', 'apSpBanner', 'apSpBio', 'apSpAvatarReset', 'apSpBannerReset', 'apSpBioReset', 'apProfilePreview', 'apProfileSave']) {
        assert.match(html, new RegExp(`id="${id}"`), id);
    }
    assert.match(html, /name="avatar"[^>]*accept="image\/png,image\/jpeg,image\/gif,image\/webp"/);
    assert.match(html, /id="apSpBio-count"[^>]*data-max="190"[^>]*>0 \/ 190</);
    assert.match(html, /\/bot-profile'/, 'the script talks to the bot-profile API');
    assert.match(html, /data-no-ajax/, 'the form is submitted by the section script, not the page-wide form handler');
    // the existing form is untouched
    for (const name of ['bot_nickname', 'bot_avatar_url', 'bot_avatar_file', 'reset_bot_avatar', 'modlog_components_v2', 'embed_color']) {
        assert.match(html, new RegExp(`name="${name}"`), name);
    }
});

test('it shows the current server profile and escapes the bio, the bot name and image links', () => {
    const botServerProfile = {
        avatarUrl: 'https://cdn.discordapp.com/guilds/1/users/2/avatars/h.png?size=128', bannerUrl: 'https://cdn.discordapp.com/guilds/1/users/2/banners/b.png?size=480',
        hasServerAvatar: true, hasServerBanner: false, bio: '<script>alert(1)</script> & "quotes"', cooldownLeftMs: 15000, bioMax: 190,
    };
    const html = render({ guild, settings: {}, customBotInfo: { bot_name: '<b>Kit</b>', bot_id: '1' }, botServerProfile });
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; (&#34;|&quot;)quotes(&#34;|&quot;)/);
    assert.doesNotMatch(html, /<b>Kit<\/b> its own/);
    assert.match(html, /data-avatar-url="https:\/\/cdn\.discordapp\.com\/guilds\/1\/users\/2\/avatars\/h\.png\?size=128"/);
    assert.match(html, /data-cooldown-ms="15000"/);
    assert.match(html, /This server currently has its own avatar for the bot/);
    assert.match(html, /This server currently has no banner for the bot/);
});

test('the new section uses theme tokens only: no hard-coded colours in its styles', () => {
    const src = fs.readFileSync(path.join(views, 'partials/manage/appearance.ejs'), 'utf8');
    const css = src.slice(src.indexOf('.ap-pcard {'), src.indexOf('.ap-count.is-over'));
    assert.ok(css.length > 200);
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
    assert.match(css, /var\(--cf-/);
    assert.doesNotMatch(src, /<%-\s*JSON\.stringify\(/, 'no <%- JSON.stringify( on this page');
});
