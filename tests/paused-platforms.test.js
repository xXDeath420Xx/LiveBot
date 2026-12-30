import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Rumble alerts are paused (core/paused-platforms.js): since 27 November 2026 every check failed, and adding any
 * channel answered "not found" while the add window, the commands and the help still offered it. Nothing offers it now,
 * nobody is checked, nobody is asked for a key, and the server that still follows someone there is told on the page.
 * No database, Discord or network: pool and interactions are fakes.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const GUILD = '100000000000000001', USER = '100000000000000002';

const { default: pool } = await import('../utils/db.js');
const { PAUSED_PLATFORMS, pausedPlatformText } = await import('../core/paused-platforms.js');
const { pauseState } = await import('../core/streamer-departure.js');
const NOTE = pausedPlatformText('rumble');

const writes = [];
let answers = () => [[]];
const run = async (q, p = []) => {
    const s = String(q).replace(/\s+/g, ' ').trim();
    if (/^(INSERT|UPDATE|DELETE|CREATE)/i.test(s)) { writes.push(s); return [{ affectedRows: 1, insertId: 1 }]; }
    return answers(s, p);
};
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
pool.execute = run;
pool.query = run;
pool.getConnection = async () => ({ query: run, execute: run, release() {} });
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

test('the reason is plain words, and only for a paused platform', () => {
    assert.deepEqual(PAUSED_PLATFORMS, ['rumble']);
    assert.match(NOTE, /^Rumble alerts have been paused since 27 November 2026: /);
    assert.equal(pausedPlatformText(' RUMBLE '), NOTE);
    for (const p of ['twitch', 'kick', 'youtube', 'tiktok', '', null, undefined, 'constructor', '__proto__']) assert.equal(pausedPlatformText(p), null, String(p));
});

test('the stream checker leaves the saved row alone and checks nobody there', async () => {
    const rows = [{ subscription_id: 1, guild_id: GUILD, platform: 'rumble', username: 'someone', streamer_id: 5, sub_channel_id: null }];
    const seen = [];
    answers = (s, p) => {
        if (!/^SELECT sub\.subscription_id, sub\.guild_id, .* FROM subscriptions sub JOIN streamers s/.test(s)) return [[]];
        const marks = [...s.slice(s.indexOf(' WHERE ')).matchAll(/([\w.]+(?: NOT)?) (?:IN \(\?\)|= \?)/g)].map((m) => m[1]);
        const skip = p[marks.indexOf('s.platform NOT')] || [];
        const kept = rows.filter((r) => !skip.includes(r.platform));
        seen.push(kept.length);
        return [kept];
    };
    const { checkStreamers } = await import('../core/stream-manager.js');
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (u) => { throw new Error(`asked ${u}`); };
    try {
        await checkStreamers({ isDefaultBot: true, guilds: { cache: new Map() }, user: { id: '1' } }, { onlyStreamerIds: new Set(['5']) });
    } finally { globalThis.fetch = realFetch; answers = () => [[]]; }
    assert.deepEqual(seen, [0], 'the row is not read for a check');
    assert.deepEqual(writes.filter((w) => /subscriptions|streamers/.test(w)), [], 'and nothing about it is changed');
});

test('/socials offers no Rumble and asks for no key; the old command says why', async () => {
    const socials = (await import('../commands/community/social.js')).default;
    assert.doesNotMatch(JSON.stringify(socials.data.toJSON()), /rumble|api_key/i);
    const { MOUNTS } = await import('../core/command-mounts.js');
    assert.equal(MOUNTS.rumble, undefined);
    const { retiredMessage } = await import('../core/retired-commands.js');
    assert.equal(retiredMessage('/socials rumble add username:someone'), NOTE);
    assert.equal(retiredMessage('!rumble list'), NOTE);

    const sent = [];
    const interaction = (group, sub, options = {}) => ({
        guildId: GUILD, guild: { id: GUILD }, user: { id: USER }, deferred: false, replied: false,
        options: { getSubcommandGroup: () => group, getSubcommand: () => sub, getString: (k) => options[k] ?? null, getUser: () => null, getChannel: () => null, getRole: () => null },
        deferReply: async () => {}, reply: async (m) => { sent.push(m.content ?? m); }, editReply: async (m) => { sent.push(m.content ?? m); },
    });
    await socials.execute(interaction('rumble', 'add'));
    await socials.execute(interaction('streamer', 'add', { platform: 'rumble', username: 'someone' }));
    assert.deepEqual(sent, [NOTE, NOTE]);
});

test('the sign-up forms ask for no key and save nothing for Rumble', async () => {
    writes.length = 0;
    const { handleStreamSignupAdd } = await import('../interactions/buttons/stream_signup_add.js');
    const { handleStreamSignupSubmit } = await import('../interactions/modals/stream_signup_submit.js');
    answers = (s) => (/FROM stream_signup_config/.test(s) ? [[{ stream_announcement_channel_id: '1', level_gate: 1 }]] : /FROM user_levels/.test(s) ? [[{ level: 9 }]] : [[]]);
    let modal = null;
    await handleStreamSignupAdd({ guild: { id: GUILD }, user: { id: USER }, showModal: async (m) => { modal = m.toJSON(); }, reply: async (m) => assert.fail(JSON.stringify(m)) });
    assert.deepEqual(modal.components.map((l) => l.component.custom_id), ['platform', 'username']);
    assert.deepEqual(modal.components[0].component.options.map((o) => o.value), ['twitch', 'kick', 'youtube', 'tiktok']);
    assert.doesNotMatch(JSON.stringify(modal), /rumble|key/i);

    const said = [];
    await handleStreamSignupSubmit({
        guild: { id: GUILD }, user: { id: USER, tag: 'u' }, fields: { getTextInputValue: (k) => ({ platform: 'Rumble', username: 'someone' })[k] },
        deferReply: async () => {}, editReply: async (m) => { said.push(m); },
    });
    assert.deepEqual(said, [NOTE]);

    const { joinFromText, addFriendsFromText, summarize } = await import('../core/self-promo-join.js');
    const link = 'https://rumble.com/user/someone';
    for (const results of [await joinFromText({ id: GUILD }, { id: USER }, '1', link), await addFriendsFromText({ id: GUILD }, USER, '1', link)]) {
        assert.deepEqual(results.map((r) => r.status), ['paused']);
        assert.equal(summarize(results), `Not added: \`someone\` (rumble). ${NOTE}`);
    }
    const { validatePlatformUser } = await import('../core/self-promo-handler.js');
    assert.equal(await validatePlatformUser('rumble', 'someone'), null, 'a posted Rumble link is not tracked either');
    assert.deepEqual(writes, []);
    answers = () => [[]];
});

async function renderPart(name, locals) {
    const { createViewEngine } = await import('../dashboard/services/view-engine.js');
    const engine = createViewEngine({ viewsDir: views, cache: false });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paused-'));
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage', name))}) %>`);
        return await engine.renderFile(file, {
            guild: { id: GUILD, name: 'Acme Gaming' }, roles: [], channels: [], voiceChannels: [], teamSubscriptions: [], twitchScheduleSyncs: [],
            scheduleTemplates: [], autoTrackConfigs: [], streamEndedSubs: [], settings: { default_edit_on_end: 0, default_delete_on_end: 1 },
            twitchRoleSyncConfig: null, twitchRoleSyncMembers: [], twitchAnalyticsData: null, consolidatedStreamers: [], ...locals,
        });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('the add windows leave Rumble out, and the one server that follows someone there is told', async () => {
    for (const f of ['add-streamer', 'edit-streamer-modal']) assert.doesNotMatch(await renderPart(f, {}), /<option value="rumble">/, f);
    const row = (platform) => ({
        id: 5, name: 'Some<one>', platforms: [platform], is_live: false, discord_user_id: null,
        subscriptions: [{ subscription_id: 1, platform, platform_username: 'Some<one>', pause: pauseState({ platform, paused: 0 }) }],
    });
    const told = await renderPart('streaming', { consolidatedStreamers: [row('rumble')] });
    assert.match(told, /data-st-platform-paused/);
    assert.ok(told.includes(`<strong>${NOTE}</strong> Nothing is posted for Some&lt;one&gt;.`), 'the reason and the name, escaped');
    assert.doesNotMatch(await renderPart('streaming', { consolidatedStreamers: [row('twitch')] }), /data-st-platform-paused/);
});

test('the dashboard refuses a Rumble channel with the reason, before it looks anything up', () => {
    const src = fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8');
    const add = src.slice(src.indexOf("app.post('/manage/:guildId/add-streamer'"));
    assert.ok(add.indexOf('pausedPlatformText(platform)') > 0 && add.indexOf('pausedPlatformText(platform)') < add.indexOf('resolveStreamerIdentity(platform'));
    for (const f of ['dashboard/content/guides/backups.js', 'dashboard/content/guides/twitch-tools.js', 'dashboard/views/docs-tailwind.ejs', 'dashboard/views/landing-chooser.ejs', 'dashboard/views/terms-tailwind.ejs', 'core/takeover-bots.js']) {
        assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /rumble/i, f);
    }
});
