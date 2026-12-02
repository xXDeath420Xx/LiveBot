/*
 * The bot's own profile in one server (core/bot-server-profile.js): image sniffing and size cap, bio rules, the
 * request body, the one-change-a-minute rule, Discord errors in plain words, CDN urls. Pure: no Discord, no database.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Routes } from 'discord.js';
import {
    BIO_MAX, IMAGE_MAX_BYTES, COOLDOWN_MS, sniffImageType, validateImage, normalizeBio, planProfileChange, cooldownLeftMs,
    explainDiscordError, guildAvatarUrl, guildBannerUrl, profileView, auditReason, beginChange, endChange, applyBotProfile, describeChanges,
} from '../core/bot-server-profile.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(16)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);

test('only PNG, JPEG, GIF and WebP are accepted, judged by the bytes and not by the file name or mime type', () => {
    assert.equal(sniffImageType(PNG), 'image/png');
    assert.equal(sniffImageType(JPEG), 'image/jpeg');
    assert.equal(sniffImageType(GIF), 'image/gif');
    assert.equal(sniffImageType(WEBP), 'image/webp');
    assert.equal(sniffImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
    assert.equal(sniffImageType(Buffer.from('MZ\x90\x00 an executable renamed .png')), null);
    assert.equal(sniffImageType(Buffer.from('RIFF....WAVE....')), null);
    assert.equal(sniffImageType(null), null);
    assert.equal(sniffImageType(Buffer.alloc(4)), null);
});

test('validateImage builds the data URI Discord wants and refuses empty, oversized and foreign files', () => {
    const ok = validateImage(PNG, 'avatar');
    assert.equal(ok.ok, true);
    assert.equal(ok.mime, 'image/png');
    assert.ok(ok.dataUri.startsWith('data:image/png;base64,'));
    assert.equal(Buffer.from(ok.dataUri.split(',')[1], 'base64').equals(PNG), true);

    assert.match(validateImage(Buffer.alloc(0), 'banner').error, /empty/);
    assert.match(validateImage(Buffer.from('hello world, not an image'), 'avatar').error, /PNG, JPEG, GIF or WebP/);
    const big = Buffer.concat([PNG, Buffer.alloc(IMAGE_MAX_BYTES)]);
    assert.match(validateImage(big, 'banner').error, /larger than 8 MB/);
    assert.equal(validateImage(Buffer.concat([PNG, Buffer.alloc(IMAGE_MAX_BYTES - PNG.length)]), 'banner').ok, true, 'exactly the cap is allowed');
});

test('bio: trimmed, empty means none, counted in characters not bytes, control characters refused', () => {
    assert.deepEqual(normalizeBio('  hello  '), { ok: true, value: 'hello' });
    assert.deepEqual(normalizeBio('   '), { ok: true, value: null });
    assert.deepEqual(normalizeBio(null), { ok: true, value: null });
    assert.deepEqual(normalizeBio('a\r\nb'), { ok: true, value: 'a\nb' });
    assert.equal(normalizeBio('x'.repeat(BIO_MAX)).ok, true);
    assert.match(normalizeBio('x'.repeat(BIO_MAX + 1)).error, new RegExp(`${BIO_MAX + 1} characters.*${BIO_MAX}`));
    // 190 emoji is 190 characters although far more bytes (and UTF-16 units)
    assert.equal(normalizeBio('\u{1F600}'.repeat(BIO_MAX)).ok, true);
    assert.equal(normalizeBio('\u{1F600}'.repeat(BIO_MAX + 1)).ok, false);
    assert.equal(normalizeBio('bad\u0000byte').ok, false);
    assert.equal(normalizeBio(42).ok, false);
});

test('planProfileChange sends only what changed, null clears, reset wins over an upload', () => {
    let p = planProfileChange({ avatar: { buffer: PNG }, bio: 'hi', currentBio: null });
    assert.equal(p.ok, true);
    assert.deepEqual(p.changed, ['avatar', 'bio']);
    assert.ok(p.body.avatar.startsWith('data:image/png;base64,'));
    assert.equal(p.body.bio, 'hi');
    assert.equal('banner' in p.body, false);

    p = planProfileChange({ avatar: { reset: true, buffer: PNG }, banner: { reset: true } });
    assert.deepEqual(p.body, { avatar: null, banner: null });

    p = planProfileChange({ resetBio: true, bio: 'ignored' });
    assert.deepEqual(p.body, { bio: null });

    // an unchanged bio is not a change; a cleared text box clears it
    assert.equal(planProfileChange({ bio: 'same', currentBio: 'same' }).ok, false);
    assert.deepEqual(planProfileChange({ bio: '', currentBio: 'same' }).body, { bio: null });
    assert.equal(planProfileChange({ bio: '', currentBio: null }).ok, false, 'clearing a bio that is already empty changes nothing');
});

test('planProfileChange collects every problem and never builds a body from a bad file', () => {
    const p = planProfileChange({ avatar: { buffer: Buffer.from('not an image at all') }, banner: { buffer: Buffer.alloc(0) }, bio: 'x'.repeat(BIO_MAX + 5) });
    assert.equal(p.ok, false);
    assert.equal(p.errors.length, 3, 'the avatar, the empty banner and the bio are each refused');
    assert.deepEqual(p.body, {});
    assert.match(planProfileChange({}).errors[0], /nothing to change/);
});

test('one change per server per minute', () => {
    const t = 1_700_000_000_000;
    assert.equal(cooldownLeftMs(null, t), 0);
    assert.equal(cooldownLeftMs(0, t), 0);
    assert.equal(cooldownLeftMs(t, t), COOLDOWN_MS);
    assert.equal(cooldownLeftMs(t - 20_000, t), COOLDOWN_MS - 20_000);
    assert.equal(cooldownLeftMs(t - COOLDOWN_MS, t), 0);
    assert.equal(cooldownLeftMs(t - 10 * COOLDOWN_MS, t), 0);
    assert.equal(cooldownLeftMs('garbage', t), 0);
});

test('only one save at a time per server in this process', () => {
    assert.equal(beginChange('g1'), true);
    assert.equal(beginChange('g1'), false);
    assert.equal(beginChange('g2'), true);
    endChange('g1');
    assert.equal(beginChange('g1'), true);
    endChange('g1'); endChange('g2');
});

test('Discord errors are put in plain words', () => {
    assert.match(explainDiscordError({ status: 429, retryAfter: 4200 }), /rate limiting.*5 seconds/);
    assert.match(explainDiscordError({ status: 429 }), /rate limiting.*few minutes/);
    assert.match(explainDiscordError({ name: 'DiscordAPIError', code: 50013, status: 403, message: 'Missing Permissions' }), /does not have permission/);
    assert.match(explainDiscordError({ code: 10007 }), /not a member/);
    const invalid = { name: 'DiscordAPIError[50035]', code: 50035, status: 400, message: 'Invalid Form Body',
        rawError: { errors: { avatar: { _errors: [{ code: 'AVATAR_RATE_LIMIT', message: 'You are changing your avatar too fast. Try again later.' }] } } } };
    assert.equal(explainDiscordError(invalid), 'Discord rejected the avatar: You are changing your avatar too fast. Try again later.');
    const two = { code: 50035, status: 400, rawError: { errors: { banner: { _errors: [{ message: 'Banner not allowed.' }] }, bio: { _errors: [{ message: 'Too long.' }] } } } };
    assert.equal(explainDiscordError(two), 'Discord rejected the banner and bio: Banner not allowed; Too long.');
    assert.match(explainDiscordError({ name: 'DiscordAPIError', code: 40000, message: 'Something odd\n happened' }), /^Discord rejected the change: Something odd happened$/);
    assert.match(explainDiscordError(new Error('getaddrinfo ENOTFOUND discord.com')), /Could not reach Discord/);
    assert.doesNotMatch(explainDiscordError(new Error('Bearer abc.def.ghi leaked')), /abc/);
});

test('CDN urls and the view the page renders', () => {
    assert.equal(guildAvatarUrl('1', '2', 'abc'), 'https://cdn.discordapp.com/guilds/1/users/2/avatars/abc.png?size=128');
    assert.equal(guildAvatarUrl('1', '2', 'a_abc'), 'https://cdn.discordapp.com/guilds/1/users/2/avatars/a_abc.gif?size=128');
    assert.equal(guildBannerUrl('1', '2', 'a_x'), 'https://cdn.discordapp.com/guilds/1/users/2/banners/a_x.gif?size=480');
    assert.equal(guildAvatarUrl('1', '2', null), null);

    const none = profileView({ guildId: '1', userId: '2', member: null });
    assert.deepEqual([none.avatarUrl, none.bannerUrl, none.hasServerAvatar, none.hasServerBanner, none.bio, none.nick, none.cooldownLeftMs], [null, null, false, false, null, null, 0]);
    // a discord.js member (nickname) and Discord's raw answer (nick) both work
    const v = profileView({ guildId: '1', userId: '2', member: { nickname: 'Kit', avatar: 'h1', banner: 'h2' }, bio: 'About', lastChangedAt: 1000, now: 11_000 });
    assert.equal(v.nick, 'Kit'); assert.equal(v.hasServerAvatar, true); assert.equal(v.hasServerBanner, true);
    assert.equal(v.bio, 'About'); assert.equal(v.cooldownLeftMs, COOLDOWN_MS - 10_000);
    assert.equal(profileView({ guildId: '1', userId: '2', member: { nick: 'Raw' } }).nick, 'Raw');
});

test('the audit-log reason names the dashboard user and carries no control characters', () => {
    const r = auditReason({ id: '123456789012345678', username: 'owner\nname', globalName: null });
    assert.equal(r, 'Bot profile changed on the CertiFried dashboard by owner name (123456789012345678)');
    assert.ok(auditReason({ id: 'x'.repeat(10), username: 'y'.repeat(500) }).length < 200);
    assert.match(auditReason(null), /unknown/);
});

test('applyBotProfile patches the bot member of that server with the reason, using the given client', async () => {
    const calls = [];
    const client = { rest: { patch: async (route, opts) => { calls.push({ route, opts }); return { avatar: 'h' }; } } };
    const answer = await applyBotProfile({ client, guildId: '111', body: { bio: null }, reason: 'why' });
    assert.deepEqual(answer, { avatar: 'h' });
    assert.equal(calls[0].route, Routes.guildMember('111', '@me'));
    assert.match(calls[0].route, /^\/guilds\/111\/members\/(@|%40)me$/);
    assert.deepEqual(calls[0].opts, { body: { bio: null }, reason: 'why' });
});

test('the server log lines say what changed', () => {
    assert.deepEqual(describeChanges(['avatar', 'banner', 'bio'], { avatar: 'data:...', banner: null, bio: 'Hello' }),
        ['Avatar replaced', "Banner reset to the bot's own", 'Bio set: Hello']);
    assert.deepEqual(describeChanges(['bio'], { bio: null }), ['Bio cleared']);
});
