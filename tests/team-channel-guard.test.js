// Team channels are for team members only (utils/team-channel-guard.js), the main bot's answer in a
// custom bot's server (utils/custom-bot-check.js), and the streamer dialog's pending "Add a platform".
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { teamChannelMap, isTeamChannel } from '../utils/team-channel-guard.js';
import { customBotNameForGuild } from '../utils/custom-bot-check.js';

const rows = [
    { guild_id: '1485188364318539837', announcement_channel_id: '1485258135307292797', members_announcement_channel_id: null, subscribers_announcement_channel_id: null },
    { guild_id: 'g2', announcement_channel_id: 'c1', members_announcement_channel_id: 'c2', subscribers_announcement_channel_id: 'c3' },
];

test('a server default channel that is its team channel is refused', () => {
    const map = teamChannelMap(rows);
    assert.equal(isTeamChannel(map, '1485188364318539837', '1485258135307292797'), true);
    assert.equal(isTeamChannel(map, 1485188364318539837n.toString(), '1485258135307292797'), true);
});

test('members and subscribers team channels count too', () => {
    const map = teamChannelMap(rows);
    for (const c of ['c1', 'c2', 'c3']) assert.equal(isTeamChannel(map, 'g2', c), true);
});

test('other channels, other servers and missing values are allowed', () => {
    const map = teamChannelMap(rows);
    assert.equal(isTeamChannel(map, '1485188364318539837', '999'), false);
    assert.equal(isTeamChannel(map, 'g3', 'c1'), false, 'c1 belongs to g2, not g3');
    assert.equal(isTeamChannel(map, 'g2', null), false);
    assert.equal(isTeamChannel(map, null, 'c1'), false);
    assert.equal(isTeamChannel(teamChannelMap([]), 'g2', 'c1'), false);
    assert.equal(isTeamChannel(teamChannelMap(undefined), 'g2', 'c1'), false);
});

test('both cross-pollinate paths check the team channel before subscribing', () => {
    const src = fs.readFileSync(new URL('../utils/streamer-cross-pollinate.js', import.meta.url), 'utf8');
    const perStreamer = src.slice(src.indexOf('export async function crossPollinateStreamer'), src.indexOf('export async function backfillCrossPollinate'));
    const perGuild = src.slice(src.indexOf('export async function crossPollinateGuild'));
    for (const [name, body] of [['crossPollinateStreamer', perStreamer], ['crossPollinateGuild', perGuild]]) {
        const guard = body.indexOf('isTeamChannel(');
        assert.ok(guard > 0, `${name} checks isTeamChannel`);
        assert.ok(guard < body.indexOf('INSERT INTO subscriptions'), `${name} checks before inserting`);
    }
});

test('customBotNameForGuild names the serving bot, null when none or on error', async () => {
    const db = (rowsOut) => ({ execute: async (sql, params) => { assert.match(sql, /guild_bot_mapping/); assert.deepEqual(params, ['g1']); return [rowsOut]; } });
    assert.equal(await customBotNameForGuild('g1', { db: db([{ bot_name: 'The Teddinator' }]) }), 'The Teddinator');
    assert.equal(await customBotNameForGuild('g1', { db: db([]) }), null);
    assert.equal(await customBotNameForGuild('g1', { db: { execute: async () => { throw new Error('down'); } } }), null);
    assert.equal(await customBotNameForGuild(null, { db: db([]) }), null);
});

test('the main bot recognises a custom bot server by guildId, not the cached guild', () => {
    const src = fs.readFileSync(new URL('../events/interactionCreate.js', import.meta.url), 'utf8');
    // (the line-up panel's sblineup: buttons are exempt, a8ab7744; the guard itself still keys on guildId)
    assert.match(src, /isDefaultBot && interaction\.guildId && [^\n]*await shouldIgnoreGuild\(interaction\.guildId\)/);
    assert.doesNotMatch(src, /isDefaultBot && interaction\.guild && await shouldIgnoreGuild/);
});

test('Save changes adds a platform typed under "Add a platform" instead of dropping it', () => {
    const src = fs.readFileSync(new URL('../dashboard/views/partials/manage/edit-streamer-modal.ejs', import.meta.url), 'utf8');
    const submit = src.slice(src.indexOf("getElementById('edit-streamer-form').addEventListener('submit'"));
    assert.ok(submit.length > 0 && src.includes("getElementById('edit-streamer-form').addEventListener('submit'"), 'a submit handler exists');
    assert.match(submit, /pendingAdd\(\)\.username/);
    assert.match(submit, /e\.preventDefault\(\)/);
    assert.match(submit, /await addPlatform\(\{ reload: false \}\)\) \{ form\.submit\(\)/);
});
