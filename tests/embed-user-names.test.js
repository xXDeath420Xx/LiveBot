import test from 'node:test';
import assert from 'node:assert/strict';
import { EmbedBuilder } from 'discord.js';
import {
    nameEmbedMentions, nameTextMentions, nameUserMentions, mentionedUserIds, userLink, linkText,
    FIELD_VALUE_MAX,
} from '../core/embed-user-names.js';

// Fictional ids only (the repository is public).
const MEMBER = '910000000000000001';
const CACHED_USER = '910000000000000002';
const LEFT = '910000000000000003';
const NOBODY = '910000000000000004';
const ROLE = '920000000000000001';
const CHANNEL = '930000000000000001';

function fakeGuild() {
    const client = {
        users: { cache: new Map([[CACHED_USER, { id: CACHED_USER, username: 'cached_user' }]]) },
    };
    return {
        id: '940000000000000001',
        client,
        members: {
            cache: new Map([[MEMBER, { displayName: 'Night Owl', user: { id: MEMBER, username: 'nightowl' } }]]),
        },
    };
}

function fakeLookup(found = {}) {
    const calls = [];
    return {
        calls,
        async request(client, ids, opts) {
            calls.push({ ids: [...ids], opts });
            const out = {};
            for (const id of ids) if (found[id]) out[id] = found[id];
            return { found: out, unknown: [], pending: [] };
        },
    };
}

test('a log embed names the member instead of leaving a mention Discord may draw as @unknown-user', async () => {
    const embed = new EmbedBuilder()
        .setTitle('User Profile Updated')
        .setDescription(`<@${MEMBER}> updated their profile`)
        .addFields({ name: 'User', value: `nightowl (${MEMBER})` });
    const lookup = fakeLookup();
    await nameEmbedMentions(embed, fakeGuild(), { lookup });
    assert.equal(embed.data.description, `[Night Owl](https://discord.com/users/${MEMBER}) updated their profile`);
    assert.equal(embed.data.fields[0].value, `nightowl (${MEMBER})`);
    assert.equal(lookup.calls.length, 0, 'a cached member needs no Discord lookup');
});

test('field values, nickname-style <@!id> and the user cache are covered; roles and channels are left alone', async () => {
    const embed = new EmbedBuilder()
        .setDescription(`<@!${CACHED_USER}> got <@&${ROLE}> in <#${CHANNEL}>`)
        .addFields({ name: 'Moderator', value: `<@${MEMBER}>` });
    await nameEmbedMentions(embed, fakeGuild(), { lookup: fakeLookup() });
    assert.equal(embed.data.description,
        `[cached\\_user](https://discord.com/users/${CACHED_USER}) got <@&${ROLE}> in <#${CHANNEL}>`);
    assert.equal(embed.data.fields[0].value, `[Night Owl](https://discord.com/users/${MEMBER})`);
});

test('someone who left is named through the lookup; an id nobody can name stays a mention', async () => {
    const embed = new EmbedBuilder().setDescription(`<@${LEFT}> and <@${NOBODY}> left`);
    const lookup = fakeLookup({ [LEFT]: { id: LEFT, username: 'gone_user', displayName: 'Gone' } });
    await nameEmbedMentions(embed, fakeGuild(), { lookup, waitMs: 5 });
    assert.equal(embed.data.description, `[Gone](https://discord.com/users/${LEFT}) and <@${NOBODY}> left`);
    assert.deepEqual(lookup.calls[0].ids.sort(), [LEFT, NOBODY]);
    assert.equal(lookup.calls[0].opts.waitMs, 5);
});

test('a failing lookup or a broken embed never stops the post', async () => {
    const embed = new EmbedBuilder().setDescription(`<@${LEFT}> left`);
    const lookup = { async request() { throw new Error('discord down'); } };
    await nameEmbedMentions(embed, fakeGuild(), { lookup });
    assert.equal(embed.data.description, `<@${LEFT}> left`);
    assert.equal(await nameEmbedMentions(null, fakeGuild()), null);
    const plain = { description: 'no mentions here' };
    assert.equal(await nameEmbedMentions(plain, fakeGuild(), { lookup }), plain);
});

test('names cannot break the link or add formatting', () => {
    assert.equal(linkText('[evil](x) *bold*'), '\\[evil\\](x) \\*bold\\*');
    assert.equal(userLink(MEMBER, 'a]b'), `[a\\]b](https://discord.com/users/${MEMBER})`);
});

test('when links would pass the limit the names go in bold, and past that the text is unchanged', () => {
    const names = { [MEMBER]: 'Night Owl' };
    const filler = 'x'.repeat(FIELD_VALUE_MAX - 40);
    const text = `${filler} <@${MEMBER}>`;
    assert.equal(nameUserMentions(text, names, FIELD_VALUE_MAX), `${filler} **Night Owl**`);
    // A long name in bold is longer than the 21-character mention it replaces.
    const tight = `${'x'.repeat(FIELD_VALUE_MAX - 22)} <@${MEMBER}>`;
    assert.equal(tight.length, FIELD_VALUE_MAX);
    assert.equal(nameUserMentions(tight, { [MEMBER]: 'N'.repeat(40) }, FIELD_VALUE_MAX), tight);
});

test('plain text with suppressed pings (DMs, ban announcements) gets the same names', async () => {
    const out = await nameTextMentions(`Welcome <@${MEMBER}>! Ask <@${NOBODY}>.`, fakeGuild(), { lookup: fakeLookup() });
    assert.equal(out, `Welcome [Night Owl](https://discord.com/users/${MEMBER})! Ask <@${NOBODY}>.`);
    assert.equal(await nameTextMentions('', fakeGuild()), '');
    assert.deepEqual([...mentionedUserIds(`<@${MEMBER}> <@!${MEMBER}> <@&${ROLE}>`)], [MEMBER]);
});
