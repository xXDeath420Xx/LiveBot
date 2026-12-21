import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ActivityType } from 'discord.js';
import { isPresenceStreaming, presenceRoleAction, reconcilePlan, knownHasRole, streamingIdsFromChunk } from '../core/presence-live-role.js';

test('a Streaming activity on any platform counts; others do not', () => {
    assert.equal(isPresenceStreaming({ activities: [{ type: ActivityType.Streaming, url: 'https://www.twitch.tv/x' }] }), true);
    assert.equal(isPresenceStreaming({ activities: [{ type: ActivityType.Streaming, url: 'https://www.youtube.com/watch?v=a' }] }), true);
    assert.equal(isPresenceStreaming({ activities: [{ type: ActivityType.Playing, name: 'Game' }] }), false);
    assert.equal(isPresenceStreaming(null), false);
    assert.equal(isPresenceStreaming({ activities: [] }), false);
});

test('start streaming adds, stop removes, no change does nothing', () => {
    assert.equal(presenceRoleAction({ streaming: true, hasRole: false }), 'add');
    assert.equal(presenceRoleAction({ streaming: false, hasRole: true }), 'remove');
    assert.equal(presenceRoleAction({ streaming: true, hasRole: true }), null);
    assert.equal(presenceRoleAction({ streaming: false, hasRole: false }), null);
});

test('bots never get it and lose it if they hold it', () => {
    assert.equal(presenceRoleAction({ streaming: true, hasRole: false, isBot: true }), null);
    assert.equal(presenceRoleAction({ streaming: true, hasRole: true, isBot: true }), 'remove');
});

test('the server pass adds streamers without it and removes holders who stopped', () => {
    const plan = reconcilePlan({ holders: new Set(['a', 'b', 'bot']), streaming: new Set(['b', 'c', 'bot2']), bots: new Set(['bot', 'bot2']) });
    assert.deepEqual(plan.add.sort(), ['c']);
    assert.deepEqual(plan.remove.sort(), ['a', 'bot']);
});

test('the Streams page gets the saved Streaming role back, so saving the form keeps it', () => {
    const server = fs.readFileSync(new URL('../dashboard/server.js', import.meta.url), 'utf8');
    assert.match(server, /presence_live_role_id: guildConfig\.presence_live_role_id/);
    const view = fs.readFileSync(new URL('../dashboard/views/partials/manage/streaming.ejs', import.meta.url), 'utf8');
    assert.match(view, /announcementSettings\.presence_live_role_id/);
    assert.match(view, /name="presence_live_role_id"/);
});

test('a member the cache dropped is answered from the last pass, so their role is still removed', () => {
    const holders = new Set(['gone-from-cache']);
    assert.equal(knownHasRole({ member: null, roleId: 'r', holders, userId: 'gone-from-cache' }), true);
    assert.equal(knownHasRole({ member: null, roleId: 'r', holders, userId: 'someone-else' }), false);
    assert.equal(knownHasRole({ member: null, roleId: 'r', holders: undefined, userId: 'x' }), undefined);
    const cached = { roles: { cache: new Map([['r', {}]]) } };
    assert.equal(knownHasRole({ member: cached, roleId: 'r', holders: new Set(), userId: 'x' }), true, 'a cached member wins');
    assert.equal(presenceRoleAction({ streaming: false, hasRole: knownHasRole({ member: null, roleId: 'r', holders, userId: 'gone-from-cache' }) }), 'remove');
});

test('streamers are read from the raw presences of a member chunk', () => {
    const data = { nonce: 'n', presences: [
        { user: { id: '1' }, activities: [{ type: ActivityType.Streaming, url: 'https://www.twitch.tv/a' }] },
        { user: { id: '2' }, activities: [{ type: ActivityType.Playing, name: 'Game' }] },
        { user: { id: '3' }, activities: [] },
        { activities: [{ type: ActivityType.Streaming }] },
    ] };
    assert.deepEqual(streamingIdsFromChunk(data), ['1']);
    assert.deepEqual(streamingIdsFromChunk({}), []);
    assert.deepEqual(streamingIdsFromChunk(null), []);
});
