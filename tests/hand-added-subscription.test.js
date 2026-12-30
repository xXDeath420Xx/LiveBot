// A member set up by hand in a server is never announced a second time by automatic tracking
// (utils/hand-added-subscription.js). Ids are fictional.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { memberHasHandAddedSubscription, handAddedSubscriptionSql } from '../utils/hand-added-subscription.js';

const fakeDb = (rows) => {
    const calls = [];
    return { calls, linked: 'the_link', execute: async (sql, params) => { calls.push({ sql, params }); return [rows]; } };
};

test('a member with a hand-added subscription in the server is reported, by server and Discord id', async () => {
    const db = fakeDb([{ subscription_id: 1 }]);
    assert.equal(await memberHasHandAddedSubscription('111', '222', db), true);
    assert.deepEqual(db.calls[0].params, ['111', '222']);
    assert.equal(await memberHasHandAddedSubscription(111n, 222n, fakeDb([{ subscription_id: 1 }])), true, 'ids may arrive as bigints');
});

test('no hand-added subscription, no server or no Discord link: nothing to protect', async () => {
    assert.equal(await memberHasHandAddedSubscription('111', '222', fakeDb([])), false);
    const db = fakeDb([{ subscription_id: 1 }]);
    assert.equal(await memberHasHandAddedSubscription('111', null, db), false);
    assert.equal(await memberHasHandAddedSubscription(null, '222', db), false);
    assert.equal(db.calls.length, 0, 'no query without both ids');
});

test('only setups made by hand count: not automatic ones, team ones or removed ones', () => {
    const sql = handAddedSubscriptionSql('the_link').replace(/\s+/g, ' ');
    assert.match(sql, /sub\.guild_id = \? AND the_link = \?/);
    assert.match(sql, /sub\.tracking_origin <> 'member'/, 'subscriptions automatic tracking made itself do not block more of it');
    assert.match(sql, /sub\.team_subscription_id IS NULL/, 'the team sync owns team subscriptions');
    assert.match(sql, /sub\.departed_at IS NULL/, 'a removed subscription announces nothing');
});

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const between = (src, from, to) => src.slice(src.indexOf(from), to ? src.indexOf(to, src.indexOf(from)) : undefined);

test('both cross-pollinate paths check for a hand-added setup before subscribing, and mark what they add as automatic', () => {
    const src = read('../utils/streamer-cross-pollinate.js');
    for (const body of [
        between(src, 'export async function crossPollinateStreamer', 'export async function backfillCrossPollinate'),
        between(src, 'export async function crossPollinateGuild'),
    ]) {
        const guard = body.indexOf('memberHasHandAddedSubscription(');
        const insert = body.indexOf('INSERT INTO subscriptions');
        assert.ok(guard > 0 && insert > guard, 'the check runs before the insert');
        assert.match(body.slice(insert, insert + 200), /tracking_origin\) VALUES \(\?, \?, \?, \?, \?, 'member'\)/);
    }
});

test('Twitch, YouTube and Kick auto-track leave a hand-added member alone', () => {
    const presence = read('../events/presenceUpdate.js');
    const guard = presence.indexOf('memberHasHandAddedSubscription(guildId, userId)');
    assert.ok(guard > 0 && presence.indexOf("INSERT INTO subscriptions", guard) > guard, 'Twitch: checked before the insert');

    const platforms = read('../core/auto-track-platforms.js');
    assert.match(between(platforms, 'async function memberAlreadyTracked', 'async function insertAutoTrackSubscription'),
        /memberHasHandAddedSubscription\(guildId, userId\)/, 'YouTube goes through memberAlreadyTracked');
    assert.match(between(platforms, 'export async function sweepLinkedKick', 'pickKickCandidates(rows').replace(/\s+/g, ' '),
        /sub\.tracking_origin <> 'member' AND sub\.departed_at IS NULL/, 'the Kick sweep skips the same members in bulk');
});
