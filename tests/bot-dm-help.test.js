import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // the voices members made are stored encrypted; their module reads the key while loading

/*
 * Whoever wrote to the bot privately was told "Global Ban Appeal: You don't have an active global ban", whatever they
 * had asked (audit of 29 December 2026, MOD-50). They are told where to get help now; an appeal from somebody on the
 * shared ban list still works. The real message handler runs against a stubbed database.
 */
const real = { execute: pool.execute, query: pool.query };
pool.execute = async (q) => (/^\s*SELECT/i.test(q) ? [[]] : [{ affectedRows: 1, insertId: 1 }]);
pool.query = pool.execute;
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { default: GlobalBanManager } = await import('../core/global-ban-manager.js');
const { default: messageCreate } = await import('../events/messageCreate.js');

const BANNED = '200000000000000881';
const manager = new GlobalBanManager(null);
manager.banCache.set(BANNED, { severity: 'high' });

async function reply(content, userId = '200000000000000882') {
    const replies = [];
    await messageCreate.execute({
        id: '1', guild: null, content, author: { id: userId, bot: false, tag: 'somebody', username: 'somebody' },
        channel: { id: '2', isDMBased: () => true, send: async (p) => { replies.push(p); } }, attachments: new Map(),
        client: { user: { id: '3' }, globalBanManager: manager, guilds: { cache: new Map() } }, reply: async (p) => { replies.push(p); },
    });
    assert.equal(replies.length, 1);
    return replies[0].embeds[0].data;
}

test('a private message to the bot is answered with where to get help', async () => {
    const said = await reply('hi, how do I get my level back?');
    assert.doesNotMatch(`${said.title} ${said.description}`, /ban appeal|global ban/i);
    assert.match(said.description, /that server's staff/);
    assert.match(said.description, /\/docs\/guides/);
    assert.doesNotMatch(said.description, /nothing to appeal/);
});

test('somebody who asks about a ban is told that they are not on the shared list', async () => {
    assert.match((await reply('please unban me')).description, /not on our shared ban list/);
    assert.match((await reply('I want to appeal')).description, /not on our shared ban list/);
});

test('somebody on the shared list still gets to appeal', async () => {
    assert.equal((await reply('unban me', BANNED)).title, 'How to Appeal');
});
