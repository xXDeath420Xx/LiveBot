/*
 * Task 6b wiring (owner decision 2026-12-09), DB-free source checks:
 *   - the stream bot Twitch connect callback provisions the chat bot channel after linking it, the own-bot-account path does not;
 *   - Kick sign-in uses the same helper; no OAuth scope list changed;
 *   - Kick Defender chat commands are dispatched on Kick only;
 *   - the hourly token check skips tokenless channel bot connections.
 * The behaviour itself is tested on the throwaway DB in tests/twitch-chat-channel.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('the stream bot Twitch callback provisions the chat bot channel after linking it, only when the link worked', () => {
    const src = read('dashboard/routes/auth-twitch-streambot.js');
    assert.match(src, /import \{ ensureTwitchChatChannel \} from '\.\.\/\.\.\/services\/certifried-bot\/chat-channels\.js';/);
    const main = src.slice(src.indexOf("router.get('/auth/twitch/streambot/callback'"), src.indexOf("router.get('/auth/twitch/streambot',"));
    const link = main.indexOf('sb.store.linkChannel(');
    const call = main.indexOf('ensureTwitchChatChannel(');
    assert.ok(link > 0 && call > link, 'called after linkChannel');
    assert.match(main, /if \(linked\.ok\) \{\s*const wasUnlinked = await forgetUnlinkedChatChannel\(sb\.store, profile\.id, \{ platform: 'twitch', channelId: twitchUserId \}, \{ log: logger \}\);\s*await ensureTwitchChatChannel\(\{ twitchUserId, login, displayName: login \}, \{ reEnable: wasUnlinked \}\);/);
    assert.ok(call < main.indexOf('return res.redirect(`${BACK}?ok=twitch_grant'), 'before the success redirect');
    const own = src.slice(src.indexOf('async function ownBotCallback'), src.indexOf("router.get('/auth/twitch/streambot/callback'"));
    assert.ok(own.length > 100 && !own.includes('ensureTwitchChatChannel'), 'the own bot account sign-in does not provision a channel');
});

test('every other Twitch link path provisions too: the Connections "link" button and the sign-in for the bot', () => {
    const bot = read('dashboard/routes/stream-bot.js');
    const link = bot.slice(bot.indexOf("router.post('/stream/bot/api/channels/link'"), bot.indexOf("router.delete('/stream/bot/api/channels/:id'"));
    const linked = link.indexOf('if (!r.ok) return res.status(409)');
    const twitch = link.indexOf("} else if (platform === 'twitch') {");
    const call = link.indexOf('ensureTwitchChatChannel({ twitchUserId: c.id, login: c.login, displayName: c.displayName }, { reEnable: wasUnlinked })');
    assert.ok(linked > 0 && twitch > linked && call > twitch && call < link.indexOf('} else {', twitch), 'Twitch only, after the link worked');
    const sc = read('dashboard/routes/stream-connect.js');
    const forBot = sc.slice(sc.indexOf('if (forBot) {'), sc.indexOf("return res.redirect(back + '?ok=linked_' + platform);"));
    const scLinked = forBot.indexOf("if (!linked.ok) return res.redirect(back + '?error=channel_taken');");
    const scCall = forBot.indexOf('ensureTwitchChatChannel({ twitchUserId: account.platformUserId');
    const kickBranch = forBot.indexOf("} else if (platform === 'kick') {");
    assert.ok(scLinked > 0 && scCall > kickBranch && kickBranch > scLinked, 'in the Twitch branch, after the link worked');
    assert.equal((sc.match(/ensureTwitchChatChannel\(/g) || []).length, 1, 'not on the multicast destination path');
});

test('Kick sign-in provisions through the same helper; no scope list changed', () => {
    const src = read('dashboard/routes/auth-tokes-bot.js');
    assert.match(src, /import \{ ensureChatChannel, .*\} from '\.\.\/\.\.\/services\/certifried-bot\/chat-channels\.js';/);
    const fn = src.slice(src.indexOf('async function ensureKickChannel'), src.indexOf('async function upsertUser'));
    assert.match(fn, /ensureChatChannel\(pool, \{ platform: 'kick', ownerId: userId, connectionId: conn\.id, channelId, channelName,\s*defenderEnabled: streamBot \? 0 : 1, featuresEnabled: streamBot \? NEW_KICK_FEATURES : null \}\)/);
    assert.ok(!/INSERT INTO tokes_channels/.test(fn), 'no second copy of the INSERT');
    assert.match(read('services/certifried-bot/chat-channels.js'), /emote_filter: false/);
});

test('Kick Defender chat commands answer on Kick only', () => {
    const src = read('services/certifried-bot/command-handler.js');
    assert.match(src, /const defCmd = platform === 'kick' && !addedByStreamBot\(channel\) \? resolveDefenderCommand\(commandName\) : null;/);
});

test('privacy: the stream bot account list has the profile\'s channels, read before the profile is deleted; unlink only switches the chat bot row off', () => {
    const src = read('core/stream-bot/privacy.js');
    assert.match(src, /store\.listChannels\(p\.id\)/);
    const del = src.slice(src.indexOf('async deleteFor(userId)'));
    assert.ok(del.indexOf('const accounts = await viewerAccounts(userId);') < del.indexOf('store.deleteOwner(userId)'), 'accounts read while the channels still exist');
    assert.ok(del.indexOf('chatBotRowsDelete(') > 0 && del.indexOf('chatBotRowsDelete(') < del.indexOf('store.deleteOwner(userId)'));
    assert.match(del, /try \{ chatRows = await chatBotRowsDelete\(own\.id\); \} catch \(err\) \{\s*logger\.warn\('\[StreamBotPrivacy\] chat bot rows delete failed', \{ profileId: own\.id, error: err\?\.message \}\);/);
    const route = read('dashboard/routes/stream-bot.js');
    const unlink = route.slice(route.indexOf("router.delete('/stream/bot/api/channels/:id'"), route.indexOf('// ── YouTube Live (H-741): look for a live broadcast now'));
    assert.match(unlink, /unlinkChatChannel\(\{ store: sb\.store, profileId: profile\.id, platform: before\.platform, channelId: before\.platform_user_id, log: logger,\s*pause: \(\) => pauseProvisionedChatChannel\(pool, \{ platform: before\.platform, channelId: before\.platform_user_id \}\) \}\)/);
    assert.ok(!unlink.includes('removeProvisionedChatChannel'), 'an unlink never deletes the row (that would delete her commands)');
    const js = read('dashboard/public/js/stream-bot.js');
    assert.match(js, /var chatBotNote = b\.getAttribute\('data-platform'\) !== 'youtube'\s*\? ' CertiFried\\'s chat bot leaves its chat if the stream bot added it\. Your chat commands are kept: link the channel again to bring them back\.' : '';/);
    assert.match(read('dashboard/views/stream-bot/connections.ejs'), /data-unlink-channel="<%= c\.id %>" data-platform="<%= c\.platform %>"/);
    // A kept row is remembered on the profile, so /privacy still reaches it (core/stream-bot/unlinked-chat-channels.js).
    assert.match(src, /for \(const c of await unlinkedChannelsOf\(p\)\) add\(c\.platform, c\.channelId\);/);
    assert.match(src, /for \(const c of profile \? await unlinkedChannelsOf\(profile\) : \[\]\)/, 'the stream bot data delete reads them too');
});

test('every link path takes a re-linked channel off the remembered list', () => {
    const grant = read('dashboard/routes/auth-twitch-streambot.js');
    const main = grant.slice(grant.indexOf("router.get('/auth/twitch/streambot/callback'"), grant.indexOf("router.get('/auth/twitch/streambot',"));
    assert.ok(main.indexOf('forgetUnlinkedChatChannel(') < main.indexOf('ensureTwitchChatChannel('), 'forgotten first, so the link knows it was on the list');
    const bot = read('dashboard/routes/stream-bot.js');
    const link = bot.slice(bot.indexOf("router.post('/stream/bot/api/channels/link'"), bot.indexOf("router.delete('/stream/bot/api/channels/:id'"));
    assert.ok(link.indexOf('forgetUnlinkedChatChannel(sb.store, profile.id, { platform, channelId: c.id }') > link.indexOf('if (!r.ok) return res.status(409)'));
    assert.ok(link.indexOf('forgetUnlinkedChatChannel(') < link.indexOf('ensureTwitchChatChannel('));
    const sc = read('dashboard/routes/stream-connect.js');
    const forBot = sc.slice(sc.indexOf('if (forBot) {'), sc.indexOf("return res.redirect(back + '?ok=linked_' + platform);"));
    assert.ok(forBot.indexOf('forgetUnlinkedChatChannel(sb.store, profile.id, { platform, channelId: account.platformUserId }') > forBot.indexOf("if (!linked.ok) return res.redirect(back + '?error=channel_taken');"));
    assert.ok(forBot.indexOf('forgetUnlinkedChatChannel(') < forBot.indexOf('ensureTwitchChatChannel(') && forBot.includes('{ reEnable: wasUnlinked }'));
});

test('the hourly Twitch token check leaves tokenless channel bot connections out', () => {
    assert.match(read('core/twitch-token-validator.js'), /WHERE platform = 'twitch' AND needs_relink = 0 AND access_token IS NOT NULL AND access_token <> ''/);
});
