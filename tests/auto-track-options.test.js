import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Auto-track options (migration 517, core/auto-track-rules.js). DB-free. What has to stay true:
 *   - a mapping without the new columns (or with the defaults) behaves exactly as before: the "Streamer" role is
 *     given, Twitch only; grant_streamer_role = 0 gives no role on any platform
 *   - a Discord streaming status is read right: Twitch login as before, a YouTube watch / youtu.be / live / channel /
 *     @handle URL, and nothing from a host that only looks like YouTube
 *   - YouTube and Kick only ride on mappings that opted in; the role gate still applies
 *   - the Kick sweep takes one Kick account per linked member and leaves out members already tracked there
 *   - the owning channel of a live video is read from the video's own fields, not from recommendations
 *   - the migration is additive and idempotent; the dashboard, /systems autotrack setup and the translations carry the
 *     options; /systems still fits the command-mounts budget
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const rules = await import('../core/auto-track-rules.js');
const yt = await import('../utils/platforms/youtube-resolve.js');
const { ActivityType } = await import('discord.js');

const UC = 'UCabcdefghijklmnopqrstuv';      // 24 characters, a valid channel id shape
const UC2 = 'UCzzzzzzzzzzzzzzzzzzzzzz';
const VID = 'dQw4w9WgXcQ';
const R1 = '100000000000000001';
const R2 = '100000000000000002';

test('a mapping without the new columns reads as today: Streamer role on, Twitch only', () => {
    const c = rules.normalizeAutoTrackConfig({ role_id: null, announcement_channel_id: '1', min_level: '3' });
    assert.equal(c.grant_streamer_role, 1);
    assert.equal(c.track_youtube, 0);
    assert.equal(c.track_kick, 0);
    assert.equal(c.min_level, 3);
    const off = rules.normalizeAutoTrackConfig({ grant_streamer_role: 0, track_youtube: 1, track_kick: '1' });
    assert.deepEqual([off.grant_streamer_role, off.track_youtube, off.track_kick], [0, 1, 1]);
    assert.equal(rules.normalizeAutoTrackConfig({ grant_streamer_role: '0' }).grant_streamer_role, 0, 'a string 0 is off');
    assert.equal(rules.normalizeAutoTrackConfig({ grant_streamer_role: null }).grant_streamer_role, 1);
});

test('the Streamer role: given by default, never when the mapping turns it off', () => {
    const roles = [
        { id: 'a', name: 'Twitch Streamer', managed: true },     // a bot/integration role is never picked
        { id: 'b', name: 'Members', managed: false },
        { id: 'c', name: 'Twitch Streamer', managed: false },
    ];
    const role = rules.findStreamerRole(roles);
    assert.equal(role.id, 'c');
    assert.equal(rules.findStreamerRole(new Map(roles.map(r => [r.id, r])).values()).id, 'c', 'works on a Collection iterator');
    assert.equal(rules.findStreamerRole([{ id: 'x', name: 'streamer', managed: false }]), null, 'case-sensitive, as before');
    assert.equal(rules.shouldGrantStreamerRole({}, role, false), true, 'no column = today: give it');
    assert.equal(rules.shouldGrantStreamerRole({ grant_streamer_role: 1 }, role, false), true);
    assert.equal(rules.shouldGrantStreamerRole({ grant_streamer_role: 0 }, role, false), false, 'MAPLE: the role is self-assign');
    assert.equal(rules.shouldGrantStreamerRole({ grant_streamer_role: 1 }, role, true), false, 'already has it');
    assert.equal(rules.shouldGrantStreamerRole({ grant_streamer_role: 1 }, null, false), false, 'no such role');
});

test('the Streamer role is never a separator, a live role, a "Non Streamer" or a ping role', () => {
    // Real names from servers that use auto-track (2026-12-22). One server gave its "<--Streamer Roles-->" divider to a member.
    const pick = (...names) => rules.findStreamerRole(names.map((name, i) => ({ id: String(i), name, managed: false })))?.name ?? null;
    assert.equal(pick('<--Streamer Roles-->'), null, 'a divider');
    assert.equal(pick('✴ ⊶▬▬⊶▬Streamer Roles▬⊷▬▬⊷ ✴', '🔴Twitch Streamer'), '🔴Twitch Streamer', 'Stab Crazies: divider listed first');
    assert.equal(pick('Non Streamer', 'Streamer'), 'Streamer', 'never the opposite role');
    assert.equal(pick('StreamerAnnouncement'), null, 'a ping role');
    assert.equal(pick('Live Streamer', 'Streamer'), 'Streamer', 'a live-now role is not given for good');
    assert.equal(pick('🔴 Live Streamer'), null);
    assert.equal(pick('🎮 Streamer'), '🎮 Streamer', 'emoji around the name are fine');
    assert.equal(pick('Streamers'), 'Streamers');
    assert.equal(pick('Kick Streamer'), 'Kick Streamer');
    assert.equal(pick('Twitch Streamer', 'Streamer'), 'Streamer', 'plain "Streamer" wins over a platform one');
});

test('streaming status: Twitch login read as before', () => {
    assert.equal(rules.twitchLoginFromUrl('https://www.twitch.tv/SomeOne'), 'someone');
    assert.equal(rules.twitchLoginFromUrl('https://twitch.tv/someone/videos?x=1'), 'someone');
    assert.equal(rules.twitchLoginFromUrl('https://www.twitch.tv/a'), null, 'one character is not a login');
    assert.equal(rules.twitchLoginFromUrl('https://www.youtube.com/watch?v=' + VID), null);
    assert.equal(rules.twitchLoginFromUrl(undefined), null);
});

test('streaming status: YouTube URLs', () => {
    const p = rules.parseYouTubeStreamUrl;
    assert.deepEqual(p(`https://www.youtube.com/watch?v=${VID}`), { videoId: VID });
    assert.deepEqual(p(`https://youtube.com/watch?feature=share&v=${VID}`), { videoId: VID });
    assert.deepEqual(p(`https://m.youtube.com/watch?v=${VID}`), { videoId: VID });
    assert.deepEqual(p(`https://youtu.be/${VID}?t=3`), { videoId: VID });
    assert.deepEqual(p(`https://www.youtube.com/live/${VID}`), { videoId: VID });
    assert.deepEqual(p(`youtube.com/watch?v=${VID}`), { videoId: VID }, 'no scheme');
    assert.deepEqual(p(`https://www.youtube.com/channel/${UC}/live`), { channelId: UC });
    assert.deepEqual(p('https://www.youtube.com/@SomeCreator/live'), { url: 'https://www.youtube.com/@SomeCreator' });
    assert.deepEqual(p('https://www.youtube.com/c/Some'), { url: 'https://www.youtube.com/c/Some' });
    for (const bad of [
        'https://www.youtube.com/watch', 'https://www.youtube.com/watch?v=short', 'https://www.youtube.com/',
        `https://youtube.com.evil.example/watch?v=${VID}`, `https://evil.example/?u=youtube.com/watch?v=${VID}`,
        'https://www.twitch.tv/someone', '', null, 'not a url at all',
        'https://www.youtube.com/channel/UCshort',
    ]) assert.equal(p(bad), null, String(bad));
    assert.equal(rules.streamingPlatform('https://www.twitch.tv/someone'), 'twitch');
    assert.equal(rules.streamingPlatform(`https://youtu.be/${VID}`), 'youtube');
    assert.equal(rules.streamingPlatform('https://kick.com/someone'), null, 'Kick never shows as a Discord status');
});

test('streaming activity picks the platform asked for', () => {
    assert.equal(rules.STREAMING_ACTIVITY, ActivityType.Streaming);
    const acts = [
        { type: ActivityType.Playing, name: 'A game', url: null },
        { type: ActivityType.Streaming, name: 'YouTube', url: `https://www.youtube.com/watch?v=${VID}` },
    ];
    assert.equal(rules.streamingActivity(acts, 'youtube'), acts[1]);
    assert.equal(rules.streamingActivity(acts, 'twitch'), null);
    assert.equal(rules.streamingActivity([{ type: ActivityType.Playing, url: `https://youtu.be/${VID}` }], 'youtube'), null, 'only a Streaming activity counts');
    assert.equal(rules.streamingActivity(undefined, 'youtube'), null);
});

test('YouTube and Kick only for mappings that opted in; the role gate still applies', () => {
    const configs = [
        { auto_id: 1, role_id: R1, announcement_channel_id: 'a' },                              // Twitch only (old row)
        { auto_id: 2, role_id: null, announcement_channel_id: 'b', track_youtube: 1 },
        { auto_id: 3, role_id: R2, announcement_channel_id: 'c', track_kick: 1, grant_streamer_role: 0 },
    ];
    const has = (...ids) => (id) => ids.includes(id);
    assert.equal(rules.matchAutoTrackConfig(configs, 'twitch', has(R1)).auto_id, 1, 'Twitch: first matching mapping, as before');
    assert.equal(rules.matchAutoTrackConfig(configs, 'twitch', has()).auto_id, 2);
    assert.equal(rules.matchAutoTrackConfig(configs, 'youtube', has(R1)).auto_id, 2);
    assert.equal(rules.matchAutoTrackConfig(configs, 'kick', has(R1)), null, 'kick mapping needs role R2');
    const k = rules.matchAutoTrackConfig(configs, 'kick', has(R2));
    assert.equal(k.auto_id, 3);
    assert.equal(k.grant_streamer_role, 0);
    assert.equal(rules.matchAutoTrackConfig([{ role_id: null }], 'youtube', has()), null, 'old rows never track YouTube');
    assert.equal(rules.matchAutoTrackConfig([{ role_id: null }], 'kick', has()), null, 'old rows never track Kick');
});

test('Kick sweep candidates: one account per linked member, already-tracked members left out', () => {
    const U1 = '300000000000000001', U2 = '300000000000000002', U3 = '300000000000000003', U4 = '300000000000000004';
    const rows = [
        { streamer_id: 9, username: 'u1second', discord_user_id: U1 },
        { streamer_id: 4, username: 'u1first', discord_user_id: U1 },
        { streamer_id: 5, username: 'u2', discord_user_id: U2 },
        { streamer_id: 6, username: 'u3', discord_user_id: U3 },
        { streamer_id: 7, username: 'u4', discord_user_id: U4 },
        { streamer_id: 8, username: 'junk', discord_user_id: 'SomeName' },   // not a snowflake: never
        { streamer_id: 10, username: null, discord_user_id: '300000000000000005' },
    ];
    const out = rules.pickKickCandidates(rows, { skipUserIds: new Set([U2]), subscribedStreamerIds: new Set([6]) });
    assert.deepEqual(out.map(r => r.username), ['u1first', 'u4']);
    assert.deepEqual(rules.pickKickCandidates([], {}), []);
});

test('option updates: only the fields sent, coerced to 0/1', () => {
    assert.deepEqual(rules.autoTrackOptionUpdates({}), { columns: [], values: [] }, 'an older page resets nothing');
    assert.deepEqual(rules.autoTrackOptionUpdates({ grant_streamer_role: false, track_kick: true }),
        { columns: ['grant_streamer_role = ?', 'track_kick = ?'], values: [0, 1] });
    assert.deepEqual(rules.autoTrackOptionUpdates({ track_youtube: 'on', role_id: 'x' }).values, [1]);
    assert.equal(rules.describeAutoTrackOptions({}), 'Twitch · gives the Streamer role');
    assert.equal(rules.describeAutoTrackOptions({ track_youtube: 1, track_kick: 1, grant_streamer_role: 0 }), 'Twitch, YouTube, Kick · no Streamer role');
});

test('the owning channel of a live video comes from the video, not the recommendations', () => {
    const html = `<html>"compactVideoRenderer":{"channelId":"${UC2}"}
        <meta itemprop="channelId" content="${UC}">
        "videoDetails":{"videoId":"${VID}","title":"Live now","channelId":"${UC}","isLive":true}`;
    assert.equal(yt.channelIdFromWatchHtml(html), UC);
    assert.equal(yt.channelIdFromWatchHtml(`"videoDetails":{"videoId":"${VID}","channelId":"${UC}"}`), UC);
    assert.equal(yt.channelIdFromWatchHtml(`"channelId":"${UC2}"`), null, 'a bare channelId anywhere is not trusted');
    assert.equal(yt.channelIdFromWatchHtml(''), null);
});

test('resolveYouTubeVideoChannelId: Data API first, then the watch page; a bad id fetches nothing', async () => {
    const seen = [];
    const fetchImpl = async (url) => {
        seen.push(url);
        if (url.includes('googleapis.com')) return { ok: true, json: async () => ({ items: [{ snippet: { channelId: UC } }] }) };
        return { ok: true, text: async () => `<meta itemprop="channelId" content="${UC2}">` };
    };
    assert.equal(await yt.resolveYouTubeVideoChannelId(VID, { key: 'k', fetchImpl }), UC);
    assert.ok(seen[0].includes(`id=${VID}`) && seen[0].includes('part=snippet'));
    seen.length = 0;
    assert.equal(await yt.resolveYouTubeVideoChannelId(VID, { key: '', fetchImpl }), UC2, 'no key: the watch page');
    assert.equal(seen[0], `https://www.youtube.com/watch?v=${VID}`);
    seen.length = 0;
    const apiDown = async (url) => { seen.push(url); if (url.includes('googleapis')) throw new Error('quota'); return { ok: true, text: async () => `<meta itemprop="channelId" content="${UC2}">` }; };
    assert.equal(await yt.resolveYouTubeVideoChannelId(VID, { key: 'k', fetchImpl: apiDown }), UC2, 'API failure falls back');
    seen.length = 0;
    assert.equal(await yt.resolveYouTubeVideoChannelId('../../etc', { key: 'k', fetchImpl }), null);
    assert.equal(seen.length, 0);
    assert.equal(await yt.resolveYouTubeVideoChannelId(VID, { key: '', fetchImpl: async () => ({ ok: false, status: 404 }) }), null);
});

test('migration 517: three columns, additive and idempotent; skipped without the table', async () => {
    const mig = await import('../migrations/517_auto_track_options.js');
    assert.equal(typeof mig.default.up, 'function');
    assert.equal(typeof mig.default.down, 'function');
    const run = async (hasTable, fn = 'up') => {
        const queries = [];
        const db = { async query(sql) { queries.push(sql); return [/information_schema/.test(sql) ? (hasTable ? [{ 1: 1 }] : []) : []]; } };
        await mig[fn](db);
        return queries;
    };
    const q = await run(true);
    assert.ok(q.some(s => /ADD COLUMN IF NOT EXISTS grant_streamer_role TINYINT\(1\) NOT NULL DEFAULT 1/.test(s)));
    assert.ok(q.some(s => /ADD COLUMN IF NOT EXISTS track_youtube TINYINT\(1\) NOT NULL DEFAULT 0/.test(s)));
    assert.ok(q.some(s => /ADD COLUMN IF NOT EXISTS track_kick TINYINT\(1\) NOT NULL DEFAULT 0/.test(s)));
    assert.ok(!(await run(false)).some(s => /ALTER/.test(s)), 'no table: nothing to alter');
    assert.ok((await run(true, 'down')).every(s => !/ALTER/.test(s) || /DROP COLUMN IF EXISTS/.test(s)));
});

test('presenceUpdate: the Streamer role goes through the option; YouTube and Kick are wired', () => {
    const src = read('events/presenceUpdate.js');
    assert.ok(!src.includes("member.roles.add(streamerRole, 'Auto-detected as Twitch streamer')"), 'the unconditional grant is gone');
    assert.ok(/grantStreamerRoleIfEnabled\(newPresence\.guild, member, matchingConfig, 'Twitch'\)/.test(src));
    assert.ok(/SELECT \* FROM guild_streamer_auto_track WHERE guild_id = \? AND enabled = 1/.test(src), 'rows without the columns still load');
    assert.ok(src.includes('.map(normalizeAutoTrackConfig)'));
    assert.ok(src.includes('autoRegisterYouTubeStatus(oldPresence, newPresence, asked)'));
    assert.equal((src.match(/await sweepLinkedKick\(client, guildId, configs\)/g) || []).length, 2, 'on-enable and startup scans sweep Kick');
    assert.ok(read('events/ready.js').includes('startLinkedKickSweeps(client)'));
    const platforms = read('core/auto-track-platforms.js');
    assert.ok(/grantStreamerRoleIfEnabled\(guild, member, config, 'YouTube'\)/.test(platforms));
    assert.ok(/grantStreamerRoleIfEnabled\(guild, member, config, 'Kick'\)/.test(platforms));
    assert.ok(!/crossPollinate/.test(platforms.replace(/^\s*\*.*$/gm, '')), 'YouTube/Kick auto-track never copies to other servers');
});

test('dashboard: the route writes the options, the page has the switches', () => {
    const route = read('dashboard/routes/features/auto-track.js');
    assert.equal((route.match(/autoTrackOptionUpdates\(req\.body\)/g) || []).length, 2, 'POST and PATCH');
    const view = read('dashboard/views/partials/manage/streaming.ejs');
    for (const id of ['at-streamerrole-', 'at-youtube-', 'at-kick-']) assert.ok(view.includes(`id="${id}<%= config.auto_id %>"`), id);
    for (const n of ['grant_streamer_role', 'track_youtube', 'track_kick']) {
        assert.ok(view.includes(`name="${n}"`), `add form: ${n}`);
        assert.ok(view.includes(`${n}: e.target.${n}.checked`), `add form sends ${n}`);
    }
    assert.ok(/name="grant_streamer_role" checked/.test(view), 'a new mapping gives the role unless unticked (today)');
});

test('/systems autotrack setup carries the options, translated, inside the command budget', async () => {
    const src = read('commands/admin/systems.js');
    const group = src.slice(src.indexOf(".setName('autotrack')"), src.indexOf('// ==================== LIVE-STYLE GROUP'));
    for (const o of ['streamer-role', 'youtube', 'kick']) assert.ok(group.includes(`opt.setName('${o}')`), o);
    for (const l of ['de', 'es-ES', 'fr', 'ja', 'pt-BR']) {
        const file = JSON.parse(read(`locales/commands/${l}.json`));
        for (const o of ['streamer-role', 'youtube', 'kick']) assert.ok(file[`systems.autotrack.setup.${o}.description`], `${l}: ${o}`);
    }
    const { buildDeployJson, commandChars, MAX_COMMAND_CHARS } = await import('../core/command-mounts.js');
    const systems = (await import('../commands/admin/systems.js')).default;
    const orientation = (await import('../commands/admin/orientation.js')).default;
    const [json] = buildDeployJson([systems, orientation], { applyRegistration: false });
    assert.equal(json.name, 'systems');
    assert.ok(commandChars(json) <= MAX_COMMAND_CHARS, `/systems is ${commandChars(json)} characters`);
    assert.ok(json.options.length <= 25);
    const setup = json.options.find(o => o.name === 'autotrack').options.find(o => o.name === 'setup');
    assert.deepEqual(setup.options.map(o => o.name), ['channel', 'role', 'streamer-role', 'youtube', 'kick']);
    assert.ok(setup.options.slice(2).every(o => o.type === 5 && !o.required), 'optional booleans');
});

// systems.js pulls in the database pool and listeners that keep the process alive.
test.after(() => setTimeout(() => process.exit(), 50));
