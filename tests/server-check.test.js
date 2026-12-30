import { test } from 'node:test';
import assert from 'node:assert/strict';
import server from '../commands/info/server.js';

function fakeInteraction({ admin = true, guild = { id: '123456789012345678' } } = {}) {
    const calls = [];
    return {
        calls, guild, guildId: guild?.id,
        memberPermissions: { has: () => admin },
        reply: async (p) => { calls.push(['reply', p]); },
        deferReply: async (p) => { calls.push(['defer', p]); },
        editReply: async (p) => { calls.push(['edit', p]); },
    };
}

test('/server check is listed and needs Manage Server', async () => {
    assert.ok(server.data.toJSON().options.some(o => o.name === 'check'));
    const i = fakeInteraction({ admin: false });
    await server.handleServerCheck(i);
    assert.equal(i.calls.length, 1);
    assert.match(i.calls[0][1].content, /Manage Server/);
    assert.equal(i.calls[0][1].ephemeral, true);
});

test('/server check says when it cannot run, instead of "everything checked out"', async () => {
    const i = fakeInteraction({ guild: { id: '123456789012345678', members: {} } });   // no members.me yet
    await server.handleServerCheck(i);
    assert.deepEqual(i.calls[0], ['defer', { ephemeral: true }]);
    assert.match(i.calls[1][1], /could not run/);
});
