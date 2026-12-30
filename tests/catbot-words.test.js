// "1 cookies" and "1 cats": the cat game says one of a thing as one.
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: cat } = await import('../commands/games/cat.js');
const real = { execute: pool.execute, query: pool.query, random: Math.random };
after(async () => { Math.random = real.random; Object.assign(pool, { execute: real.execute, query: real.query }); await pool.end().catch(() => {}); });

/** /cat <group> <sub> with these rows in the database; returns the text of the answer. */
async function say(sub, rows, { group = null, options = {} } = {}) {
    pool.execute = pool.query = async (sql) => {
        const hit = Object.entries(rows).find(([part]) => sql.includes(part));
        return /^\s*SELECT/i.test(sql) ? [hit ? hit[1] : []] : [{ affectedRows: 1, insertId: 1 }];
    };
    Math.random = () => 0.5;   // no critical bake
    const said = [];
    const get = (name) => options[name] ?? null;
    await cat.execute({
        guildId: '100000000000000001', user: { id: '100000000000000002', username: 'ada' }, member: { permissions: { has: () => true } }, guild: { name: 'Fixture', members: { cache: new Map() } },
        options: { getSubcommandGroup: () => group, getSubcommand: () => sub, getString: get, getInteger: get, getUser: get },
        reply: async (m) => { said.push(m); return m; },
    });
    return said.map((m) => [m.content, ...(m.embeds ?? []).flatMap((e) => [e.data.description, e.data.footer?.text])].filter(Boolean).join('\n')).join('\n');
}

test('cookies, cats and boosted catches: one, and more', async () => {
    assert.match(await say('cookie', { catbot_game_profile: [{ cookies: 0, bakery_level: 0 }] }, { group: 'game' }), /\+\*\*1\*\* cookie\. You have \*\*1\*\*\./);
    assert.match(await say('cookie', { catbot_game_profile: [{ cookies: 4, bakery_level: 2 }] }, { group: 'game' }), /\+\*\*3\*\* cookies\. You have \*\*7\*\*\./);
    const board = await say('leaderboard', { catbot_catches: [{ user_id: '3', cats: 2, value: 1 }, { user_id: '4', cats: 1, value: 1 }] });
    assert.match(board, /\*\*2\*\* cats\n.*\*\*1\*\* cat$/m);
    const prism = (n) => ({ id: n, name: `Prism ${n}`, creator_id: '3', catches_boosted: n });
    assert.match(await say('prisms', { catbot_prisms: [prism(1), prism(2)] }), /boosted 1 catch\n.*boosted 2 catches/);
});
