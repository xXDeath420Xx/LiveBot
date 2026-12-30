/*
 * "Show me", "Post a test" and the line about the next post (core/post-previews), with a made-up feature: what the page gets, what a
 * test looks like in Discord, and when it is refused.
 */
import { previewWorld, NEWS, QUIET, HIDDEN, ROLE, ADMIN } from './fixtures/preview-world.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags, StringSelectMenuBuilder } from 'discord.js';
import sharp from 'sharp';
import fs from 'node:fs';
import { asTest, FEATURES } from '../core/post-previews/index.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { ROOT } from './fixtures/page-script.js';
import { formOf } from '../core/post-previews/form.js';
import { fromSite, remember } from '../core/post-previews/outside.js';
import { dayOf, serverTime, span } from '../core/post-previews/when.js';

/** A feature that posts what its form says. */
const thing = (more = {}) => ({ thing: async () => ({ default: {
    settings: async ({ form, id }) => (id === 'gone' ? null : { channel: form.id('channel_id', NEWS), text: form.text('text', 'saved words'), on: form.on('enabled', 1) }),
    channel: (s) => s.channel,
    next: async (s) => (s.on ? 'when it rains' : { missing: ['switch it on'] }),
    build: async (s) => ({ message: { content: s.text }, from: 'the last shower' }),
    ...more,
} }) });

test('the form counts as it stands; what it leaves out is what is saved', async () => {
    const w = previewWorld({ features: thing() });
    assert.equal((await w.show('thing')).messages[0].content, 'saved words');
    const shown = await w.show('thing', { form: { text: 'not saved yet' } });
    assert.equal(shown.messages[0].content, 'not saved yet');
    assert.deepEqual([shown.note, shown.example, shown.line], ['Made from the last shower.', false, { text: 'Next post: when it rains.', tone: '' }]);
    await assert.rejects(w.show('nothing'), { message: 'There is no preview for that.', status: 404 });
    await assert.rejects(w.show('toString'), { status: 404 });
    await assert.rejects(w.show('thing', { id: 'gone' }), { status: 404 });
});

test('the line names everything that is still missing before anything can come', async () => {
    const line = async (form, options = {}) => (await previewWorld({ features: thing(), ...options }).line('thing', { form })).text;
    assert.equal(await line({ channel_id: '' }), 'Nothing comes yet: choose a channel.');
    assert.equal(await line({ channel_id: '', enabled: false }), 'Nothing comes yet: switch it on and choose a channel.');
    assert.equal(await line({ channel_id: '100000000000000555' }), 'Nothing comes yet: the channel is gone, choose another one.');
    assert.equal(await line({ channel_id: HIDDEN }), 'Nothing comes yet: the bot cannot see the channel, it needs View Channel there.');
    assert.equal(await line({}, { lacks: ['SendMessages', 'EmbedLinks'] }), 'Nothing comes yet: the bot may not write in #news, it needs Send Messages and Embed Links there.');
});

test('a test goes to the chosen channel, says what it is, and pings nobody', async () => {
    const w = previewWorld({ features: thing() });
    const done = await w.test('thing', { form: { text: `<@&${ROLE}> @everyone look` } });
    assert.match(done.text, /^Posted in #news, marked as a test\. Nobody was pinged\.$/);
    assert.match(done.url, new RegExp(`/${NEWS}/`));
    assert.equal(w.sent.length, 1);
    const [{ to, content, allowedMentions, flags }] = w.sent;
    assert.equal(to, NEWS);
    assert.equal(content, `-# This is a test from the dashboard, sent by <@${ADMIN}>. Nobody was pinged.\n<@&${ROLE}> @everyone look`);
    assert.deepEqual(allowedMentions, { parse: [] });
    assert.ok(flags & MessageFlags.SuppressNotifications, 'and no phone rings');
    assert.deepEqual(w.wrote, []);
});

test('the bot does not write where the person at the page may not, nor where it may not itself', async () => {
    const refused = async (options, form, message) => {
        const w = previewWorld({ features: thing(), ...options });
        await assert.rejects(w.test('thing', { form }), { message });
        assert.deepEqual(w.sent, []);
    };
    await refused({}, { channel_id: QUIET }, 'You cannot write in #quiet yourself, so the bot does not post there for you.');
    await refused({ lacks: ['EmbedLinks'] }, {}, 'The bot may not write in #news, it needs Embed Links there.');
    await refused({}, { channel_id: '' }, 'Choose a channel.');
    await refused({ features: thing({ build: async () => ({ nothing: 'Nothing would be posted.' }) }) }, {}, 'Nothing would be posted.');
});

test('what members get as a direct message is tested on whoever asks for it', async () => {
    const w = previewWorld({ features: thing({ channel: undefined }) });
    assert.equal((await w.test('thing')).text, 'Sent to you as a direct message, marked as a test.');
    assert.equal(w.sent[0].to, `dm:${ADMIN}`);
});

test('a test keeps the message as it is, but its buttons do nothing; a link still opens', () => {
    const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('claim').setLabel('Claim').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setURL('https://example.com').setLabel('Site').setStyle(ButtonStyle.Link));
    const menu = new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('pick').addOptions({ label: 'a', value: 'a' }));
    const embeds = [new EmbedBuilder().setTitle('Prize')];
    const out = asTest({ content: 'x'.repeat(2000), embeds, components: [row, menu], username: 'Somebody', allowedMentions: { parse: ['everyone'] }, flags: MessageFlags.SuppressEmbeds }, ADMIN);
    assert.equal(out.embeds, embeds);
    assert.equal(out.content.length, 2000);
    assert.deepEqual(out.components.flatMap((r) => r.components.map((c) => !!c.disabled)), [true, false, true]);
    assert.deepEqual(out.allowedMentions, { parse: [] });
    assert.equal(out.flags, MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications);
    assert.equal('username' in out, false);
    const v2 = asTest({ components: [{ type: 17, components: [{ type: 10, content: 'Hello' }, { type: 1, components: [{ type: 2, style: 1, custom_id: 'a' }] }] }], flags: MessageFlags.IsComponentsV2 }, ADMIN);
    assert.equal('content' in v2, false);
    assert.match(v2.components[0].content, /This is a test/);
    assert.equal(v2.components[1].components[1].components[0].disabled, true);
});

test('the page gets the message ready to draw: names, buttons, menus and the pictures the bot made', async () => {
    const picture = await sharp({ create: { width: 2000, height: 500, channels: 3, background: '#336699' } }).png().toBuffer();
    const message = {
        content: `Hi <@${ADMIN}>, <@&${ROLE}> see <#${NEWS}> or <#${HIDDEN}>`,
        embeds: [new EmbedBuilder().setTitle('Week 1').setColor('#123456').setURL('https://example.com/a').setAuthor({ name: 'By', iconURL: 'https://example.com/i.png' })
            .setThumbnail('https://example.com/t.png').setImage('attachment://week.png').setFooter({ text: 'foot' }).setTimestamp(new Date('2026-12-20T10:00:00Z')).addFields({ name: 'a', value: 'b', inline: true })],
        files: [{ attachment: picture, name: 'week.png' }, { attachment: Buffer.from('not a picture'), name: 'notes.txt' }],
        components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('c').setLabel('Go').setStyle(ButtonStyle.Primary).setEmoji('🎉'),
            new ButtonBuilder().setURL('https://example.com').setLabel('Site').setStyle(ButtonStyle.Link))],
    };
    const w = previewWorld({ features: thing({ build: async () => ({ message, as: { username: 'Webhook', avatarURL: 'https://example.com/w.png' }, example: 'all of it is made up' }) }) });
    const shown = await w.show('thing');
    const [m] = shown.messages;
    assert.deepEqual([shown.note, shown.example], ['Example: all of it is made up.', true]);
    assert.deepEqual([m.username, m.avatarUrl], ['Webhook', 'https://example.com/w.png']);
    assert.deepEqual(m.names, { channels: { [NEWS]: 'news', [HIDDEN]: 'a private channel' }, roles: { [ROLE]: { name: 'Fans', color: '#ff8800' } }, users: { [ADMIN]: 'ada' } });
    const [e] = m.embeds;
    assert.equal(e.color, 0x123456);
    assert.deepEqual([e.title, e.url, e.author, e.thumbnail, e.footer, e.timestamp], ['Week 1', 'https://example.com/a', { name: 'By', iconUrl: 'https://example.com/i.png' }, { url: 'https://example.com/t.png' }, { text: 'foot' }, '2026-12-20T10:00:00.000Z']);
    const drawn = await sharp(Buffer.from(e.image.url.split(',')[1], 'base64')).metadata();
    assert.deepEqual([e.image.url.slice(0, 23), drawn.width], ['data:image/webp;base64,', 1040]);
    assert.deepEqual(m.attachments, [{ url: null, placeholder: 'notes.txt' }], 'the picture is in the embed, not under it as well');
    assert.deepEqual(m.buttons, [{ label: 'Go', style: 'primary', emoji: '🎉' }, { label: 'Site', style: null, emoji: null }]);
});

test('values of a form: wrong types and other people\'s input become nothing', () => {
    const f = formOf({ a: ' hi ', b: '', c: { x: 1 }, id: NEWS, bad: '12; DROP', all: 'everyone', on: 'on', off: false, n: '500', many: [NEWS, 'x', 5], pick: 'red' });
    assert.deepEqual([f.text('a'), f.text('b', 'saved'), f.text('c'), f.text('none', 'saved')], ['hi', null, null, 'saved']);
    assert.deepEqual([f.id('id'), f.id('bad'), f.id('all'), f.id('all', null, ['everyone']), f.id('none', NEWS), f.id('none', null)], [NEWS, null, null, 'everyone', NEWS, null]);
    assert.deepEqual([f.on('on'), f.on('off', true), f.on('none', 1), f.on('none')], [true, false, true, false]);
    assert.deepEqual([f.number('n', 5, 1, 100), f.number('a', 5, 1, 100), f.number('none', 5, 1, 100)], [100, 5, 5]);
    assert.deepEqual([f.ids('many'), f.ids('none', `${NEWS},${ROLE}`)], [[NEWS], [NEWS, ROLE]]);
    assert.deepEqual([f.one('pick', 'blue', ['red', 'blue']), f.one('a', 'blue', ['red', 'blue'])], ['red', 'blue']);
    assert.equal(formOf([1]).has('0'), false);
    assert.equal(formOf({}).has('constructor'), false);
});

test('times are the server\'s own, with the date when it is not this week', async () => {
    previewWorld({ timezone: 'America/New_York' });
    const now = Date.UTC(2027, 0, 6, 12);   // a Wednesday
    assert.equal(await serverTime('1', Date.UTC(2027, 0, 11, 14), now), 'Monday 09:00, your server\'s time');
    assert.equal(await serverTime('1', Date.UTC(2027, 0, 7, 3), now), 'today 22:00, your server\'s time');
    assert.equal(await serverTime('1', Date.UTC(2027, 0, 7, 14), now), 'tomorrow 09:00, your server\'s time');
    assert.equal(await serverTime('1', Date.UTC(2027, 1, 14, 5, 30), now), 'Sunday 14 February, 00:30, your server\'s time');
    assert.equal(dayOf(Date.UTC(2027, 0, 3), new Date(now)), '3 January');
    assert.equal(dayOf(Date.UTC(2026, 11, 3), new Date(now)), '3 December 2026');
    assert.deepEqual([span(1), span(15), span(60), span(360)], ['a minute', '15 minutes', 'an hour', '6 hours']);
});

test('what is read from other sites is asked for once, and again after it failed', async () => {
    let asked = 0;
    const make = async () => { asked++; if (asked === 1) throw new Error('away'); return asked; };
    await assert.rejects(remember('k', make));
    assert.deepEqual([await remember('k', make), await remember('k', make), asked], [2, 2, 2]);
    assert.equal(await fromSite('slow', () => new Promise((r) => setTimeout(r, 200, 'late').unref()), 20), null, 'nobody waits forever');
    assert.equal(await fromSite('gone', async () => { throw new Error('404'); }), null);
});

test('every feature loads and has its parts; every page that names one names one that is there', async () => {
    for (const [key, load] of Object.entries(FEATURES)) {
        const { default: def } = await load();
        for (const part of ['settings', 'next', 'build']) assert.equal(typeof def?.[part], 'function', `${key}.${part}`);
    }
    for (const [page, spec] of Object.entries(FEATURE_SPECS)) {
        for (const post of spec.posts ?? []) {
            assert.ok(Object.hasOwn(FEATURES, post.feature), `${page}: ${post.feature}`);
            const { default: def } = await FEATURES[post.feature]();
            assert.equal(!!post.dm, !def.channel, `${page}: ${post.feature} says whether the test is sent to whoever asks`);
        }
    }
    const views = fs.readdirSync(`${ROOT}/dashboard/views/partials/manage`).map((f) => fs.readFileSync(`${ROOT}/dashboard/views/partials/manage/${f}`, 'utf8')).join('\n');
    const named = [...views.matchAll(/pp: \{ feature: '([\w-]+)'(?! \+)(.*?)%>/g)];
    assert.ok(named.length > 5);
    for (const [, feature, rest] of named) {
        assert.ok(Object.hasOwn(FEATURES, feature), feature);
        assert.equal(/dm: true/.test(rest), !(await FEATURES[feature]()).default.channel, feature);
    }
});
