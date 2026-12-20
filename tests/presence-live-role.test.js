import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ActivityType } from 'discord.js';
import { isPresenceStreaming, presenceRoleAction, reconcilePlan } from '../core/presence-live-role.js';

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
