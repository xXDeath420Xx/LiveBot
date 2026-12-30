import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';
import { addFriendsFromText, joinFromText, parseLinksBlock, summarize } from '../core/self-promo-join.js';
import { handleSelfPromoMessage } from '../core/self-promo-handler.js';
import { signUpStream } from '../core/stream-signup.js';
import { miniDb } from './fixtures/mini-sql.js';

test('parseLinksBlock: extracts + dedupes platforms from pasted links (any separator)', () => {
  const text = `https://twitch.tv/MyName
  https://kick.com/myname
  https://www.youtube.com/@MyChannel , https://trovo.live/s/MyName
  https://twitch.tv/myname`; // dup of first (case-insensitive)
  const out = parseLinksBlock(text);
  const platforms = out.map(o => o.platform).sort();
  // Trovo is no longer a supported platform, so its link is ignored rather than parsed.
  assert.deepEqual(platforms, ['kick', 'twitch', 'youtube']);
});

test('parseLinksBlock: ignores non-stream text', () => {
  assert.deepEqual(parseLinksBlock('hello there, follow me!'), []);
  assert.deepEqual(parseLinksBlock(''), []);
});

test('summarize: empty results → guidance', () => {
  assert.match(summarize([]), /couldn't find any valid/i);
});

test('summarize: groups added / already / invalid', () => {
  const s = summarize([
    { status: 'added', platform: 'twitch', username: 'a' },
    { status: 'added', platform: 'kick', username: 'b', synced: true },
    { status: 'already', platform: 'youtube', username: 'c' },
    { status: 'invalid', platform: 'trovo', username: 'd' },
  ]);
  assert.match(s, /✅ Added: .*twitch.*kick.*auto-linked/s);
  assert.match(s, /Already on the list: .*youtube/);
  assert.match(s, /Couldn't verify.*trovo/);
});

/*
 * Staff took a stream off the list. It stays off, whoever asks and whichever way (29 December 2026): self-promo let its owner put it back
 * by posting the link, the stream sign-up did not. TikTok, because its name is its id and nothing has to be asked for.
 */
const G = '100000000000000001', MEMBER = '100000000000000002', LIST = '100000000000000011';
const TOLD = /\*\*someone\*\* was taken off the list here\. Ask a moderator to put it back\./;
let servers = 0;
function removedStream(config = {}) {
  const guildId = `1000000000000001${String(++servers).padStart(2, '0')}`;   // the settings are remembered per server
  const db = miniDb({
    self_promo_config: [{ guild_id: guildId, enabled: 1, channel_id: LIST, same_channel: 1, announcement_channel_id: null, auto_subscribe: 1, keep_message: 0, allowed_platforms: null, whitelisted_role_ids: null, ...config }],
    streamers: [{ streamer_id: 8, platform: 'tiktok', platform_user_id: 'someone', username: 'someone', discord_user_id: MEMBER, discord_link_source: 'old', profile_image_url: null }],
    subscriptions: [{ subscription_id: 5, guild_id: guildId, streamer_id: 8, announcement_channel_id: '55', custom_message: 'hello', team_subscription_id: null, paused: 1, departed_at: new Date(), departed_reason: 'manual' }],
    twitch_teams: [], guild_config: [], community_twitch_links: [],
  });
  Object.assign(pool, { execute: db.execute, query: db.query, getConnection: db.getConnection });
  const before = JSON.stringify(db.tables.subscriptions);
  return { guildId, guild: { id: guildId, name: 'A server' }, untouched: () => assert.equal(JSON.stringify(db.tables.subscriptions), before) };
}
const member = (said) => ({ id: MEMBER, displayName: 'someone', user: { id: MEMBER, username: 'someone', tag: 'someone' }, roles: { cache: new Collection() }, send: async (t) => { said.push(t); } });

test('a stream staff took off the list stays off in the form, for its owner and for a friend, and both hear whom to ask', async () => {
  const s = removedStream();
  const own = await joinFromText(s.guild, { ...member([]), guild: s.guild }, LIST, 'https://www.tiktok.com/@someone');
  assert.deepEqual(own.map((r) => r.status), ['removed']);
  assert.match(summarize(own), TOLD);
  assert.deepEqual((await addFriendsFromText(s.guild, MEMBER, LIST, 'https://www.tiktok.com/@someone')).map((r) => r.status), ['removed']);
  s.untouched();
});

test('the same when they post their link: told each time their post goes away, once a day where posts stay', async () => {
  for (const keep_message of [0, 1]) {
    const s = removedStream({ keep_message });
    const said = [];
    let deleted = 0;
    const message = { guild: s.guild, channel: { id: LIST }, author: { id: MEMBER, tag: 'someone' }, member: { ...member(said), guild: s.guild }, content: 'I am live https://www.tiktok.com/@someone', delete: async () => { deleted++; }, react: async () => {}, reply: async () => null };
    for (let i = 0; i < 3; i++) assert.equal(await handleSelfPromoMessage(message), true);
    assert.deepEqual([deleted, said.length], keep_message ? [0, 1] : [3, 3]);
    assert.match(said[0], TOLD);
    assert.equal(/^Your post is up\. /.test(said[0]), !!keep_message);
    s.untouched();
  }
});

test('the stream sign-up says the same', async () => {
  const s = removedStream();
  const r = await signUpStream({ guildId: s.guildId, userId: MEMBER, platform: 'tiktok', identity: { platformUserId: 'someone', canonicalUsername: 'someone', profileImageUrl: null }, channelId: '55' });
  assert.equal(r.ok, false);
  assert.match(r.text, TOLD);
  s.untouched();
});
