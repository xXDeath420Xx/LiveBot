import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { refreshAllPins } from '../core/holiday-manager.js';
import { refreshAllAutoReplies } from '../core/holiday-auto-reply.js';

/*
 * Live holiday countdowns: the main bot's process edits every server's pinned countdown and auto-replies through the
 * server's own bot. It used its own client, so in a server with its own bot the countdown failed three times and was
 * switched off. A server no bot can see yet (still connecting) is not a failure. Fakes only.
 */
const OWN = '200000000000000001';      // a server with its own bot
const LATER = '200000000000000002';    // a server whose bot is not connected yet
const GONE = '200000000000000003';     // the main bot is there, the message is not
const CHANNEL = '400000000000000001';
const real = { execute: pool.execute, query: pool.query };
const updates = [];
const rowsOf = (id, messageColumn) => [OWN, LATER, GONE].map((guild_id, i) => ({
    id: i + 1, guild_id, slug: 'christmas', channel_id: CHANNEL, [messageColumn]: `50000000000000000${i}`, failures_since_success: 2, last_days_remaining: -1,
}));
const answer = async (sql, p = []) => {
    if (/^\s*SELECT \* FROM holiday_countdown_pins/.test(sql)) return [rowsOf('pins', 'message_id')];
    if (/^\s*SELECT \* FROM holiday_countdown_auto_replies/.test(sql)) return [rowsOf('replies', 'reply_message_id')];
    if (/^\s*UPDATE/.test(sql)) { updates.push([/disabled_reason/.test(sql) ? 'off' : /last_updated_at/.test(sql) ? 'ok' : 'failed', p.at(-1)]); return [{ affectedRows: 1 }]; }
    return [[]];
};
pool.execute = answer; pool.query = answer;

const edits = [];
const clientWith = (name, guildId, found = true) => ({
    guilds: { cache: new Map([[guildId, { channels: { fetch: async () => ({ isTextBased: () => true, messages: { fetch: async () => (found ? { edit: async () => { edits.push(name); } } : null) } }) } }]]) },
});
const main = clientWith('main bot', GONE, false);
const own = clientWith('own bot', OWN);
test.before(() => { global.botManager = { getClientForGuild: (id) => (id === OWN ? own : main) }; });
test.after(async () => { delete global.botManager; pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {}); });

for (const [what, refresh] of [['pinned countdowns', refreshAllPins], ['countdown auto-replies', refreshAllAutoReplies]]) {
    test(`${what}: edited by the server's own bot; only a real failure counts`, async () => {
        updates.length = 0; edits.length = 0;
        const out = await refresh(main);
        assert.deepEqual(edits, ['own bot']);
        assert.deepEqual(updates, [['ok', 1], ['off', 3]], 'updated, left alone while its bot connects, and off after the third real failure');
        assert.deepEqual(out, { updated: 1, failed: 1, disabled: 1, skipped: 1 });
    });
}
