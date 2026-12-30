import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import pool from '../utils/db.js';
import { handleCustomPrefixCommand, runCustomCommand, previewCustomResponse, invalidateCommandCache } from '../core/custom-command-handler.js';
import { checkResponse } from '../core/custom-commands.js';
import { validateTemplate, renderTemplate } from '../core/custom-command-vars.js';

/* {count} in a custom command: how often it was used, this run included, also in the spellings of StreamElements and Nightbot. */
const G = '200000000000000001';
const row = { id: 7, guild_id: G, command_name: 'hug', response: '{sender} hugged. That is hug number {count}.', action_type: 'reply', required_roles: null, allowed_channels: null, use_count: 41 };
const db = { uses: 41, down: false };
const real = pool.execute;
pool.execute = async (sql) => {
    if (/SELECT \* FROM custom_commands/.test(sql)) return [[{ ...row }]];
    if (/UPDATE custom_commands SET use_count = LAST_INSERT_ID\(use_count \+ 1\)/.test(sql)) {
        if (db.down) throw new Error('gone');
        db.uses += 1;
        return [{ affectedRows: 1, insertId: db.uses }];
    }
    return [[]];
};
test.after(async () => { pool.execute = real; await pool.end().catch(() => {}); });
test.beforeEach(() => { db.uses = 41; db.down = false; row.response = '{sender} hugged. That is hug number {count}.'; invalidateCommandCache(G, 'hug'); });

const user = { id: '300000000000000001', username: 'sam', tag: 'sam' };
const guild = { id: G, name: 'Test server', members: { fetch: async () => ({ displayName: 'Sam' }) } };
async function type() {
    const said = [];
    await handleCustomPrefixCommand({
        guild, author: user, member: { displayName: 'Sam', roles: { cache: new Collection() } }, channel: { id: '1', name: 'general' }, channelId: '1',
        mentions: { users: new Collection(), members: new Collection() }, reply: async (m) => { said.push(m.content); },
    }, 'hug', []);
    return said[0];
}

test('each run shows the next number and is counted once', async () => {
    assert.equal(await type(), 'Sam hugged. That is hug number 42.');
    assert.equal(await type(), 'Sam hugged. That is hug number 43.', 'the command itself is remembered, its counter is not');
    assert.equal(db.uses, 43);
    let slash;
    await runCustomCommand({ guild, guildId: G, channel: { id: '1', name: 'general' }, channelId: '1', user, member: { displayName: 'Sam', roles: { cache: new Collection() } }, options: { getMember: () => null, getUser: () => null, getString: () => null }, reply: async (m) => { slash = m.content; } }, row);
    assert.equal(slash, 'Sam hugged. That is hug number 44.');
    assert.equal(db.uses, 44);
});

test('a command without {count} is still counted once, and the other bots\' spellings work', async () => {
    row.response = 'hi';
    assert.equal(await type(), 'hi');
    await new Promise(setImmediate);
    assert.equal(db.uses, 42);
    row.response = '${count} and $(count)';
    invalidateCommandCache(G, 'hug');
    assert.equal(await type(), '43 and 43');
});

test('a counter that cannot be saved does not stop the reply', async () => {
    db.down = true;
    assert.equal(await type(), 'Sam hugged. That is hug number 42.');
});

test('the page accepts it, its Test shows the first use, and the stream bot still says it has none', async () => {
    assert.deepEqual(checkResponse('{count} ${count} $(count)').warnings, []);
    assert.equal((await previewCustomResponse(guild, user, 'Used {count} time(s)')).content, 'Used 1 time(s)');
    assert.equal(db.uses, 41, 'a test is not a use');
    assert.match(validateTemplate('{count}').warnings[0], /works only in Discord custom commands/);
    assert.equal((await renderTemplate('{count}', { values: { count: 9 } })).text, '{count}');
});
