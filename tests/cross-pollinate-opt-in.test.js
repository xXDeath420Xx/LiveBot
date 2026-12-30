import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

/*
 * Cross-pollination is off unless a server turned it on (guilds.cross_pollinate_enabled, migration 557).
 * Owner ruling 2026-12-25: a default stream channel is not consent, and nothing may switch it on for a server.
 */

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const between = (src, from, to) => src.slice(src.indexOf(from), to ? src.indexOf(to, src.indexOf(from)) : undefined);
const src = read('../utils/streamer-cross-pollinate.js');

test('the column defaults to off for every server', () => {
    const mig = read('../migrations/557_cross_pollinate_opt_in.js');
    assert.match(mig, /cross_pollinate_enabled TINYINT\(1\) NOT NULL DEFAULT 0/);
    assert.doesNotMatch(mig, /UPDATE guilds SET cross_pollinate_enabled\s*=\s*1/, 'no server is switched on by the migration');
});

test('pushing a streamer out only reaches servers that switched it on', () => {
    const body = between(src, 'export async function crossPollinateStreamer', 'export async function backfillCrossPollinate');
    const select = body.indexOf('FROM guilds');
    assert.ok(select > 0);
    assert.match(body.slice(select, select + 300), /cross_pollinate_enabled = 1/);
});

test('only accounts people signed in to are shared between servers', () => {
    const push = between(src, 'export async function crossPollinateStreamer', 'export async function backfillCrossPollinate');
    assert.ok(push.indexOf('isSignedIn(streamerId, discordUserId)') < push.indexOf('FROM guilds'), 'asked first');
    assert.doesNotMatch(src, /FROM streamers WHERE discord_user_id/, 'a link typed or claimed in one server is not used in another');
});

test('pulling streamers into a server stops before any work while it is off', () => {
    const body = between(src, 'export async function crossPollinateGuild');
    const gate = body.indexOf('isCrossPollinateEnabled(guildId)');
    assert.ok(gate > 0 && gate < body.indexOf('signedInStreamers()'), 'the opt-in is read before streamers are listed');
    assert.ok(gate < body.indexOf('INSERT INTO subscriptions'));
});

test('a failed opt-in read counts as off', () => {
    const fn = between(src, 'export async function isCrossPollinateEnabled', 'export async function crossPollinateStreamer');
    assert.match(fn, /catch[\s\S]*return false/);
    assert.match(fn, /=== 1/);
});

test('saving a stream channel never starts cross-pollination; only turning the switch on does', () => {
    for (const file of ['../dashboard/server.js', '../dashboard/routes/api/features/streaming.js']) {
        const s = read(file);
        assert.doesNotMatch(s, /hadChannel/, `${file}: a newly set channel is not a trigger`);
        let at = s.indexOf('crossPollinateGuild(guildId');
        assert.ok(at > 0, file);
        while (at > 0) {
            assert.match(s.slice(Math.max(0, at - 400), at), /crossPollinateTurnedOn/, `${file}: the call is behind the switch`);
            at = s.indexOf('crossPollinateGuild(guildId', at + 1);
        }
    }
});
