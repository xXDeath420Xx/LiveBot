/*
 * While Last.fm refuses CertiFried's key (core/lastfm-status.js), nothing that needs it is offered: not as a command, not in
 * the takeover plan, not as an achievement, not as a stream variable. Whoever reaches a command anyway is told why, and a
 * link made before can still be removed. A fake database, no network.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);   // the Spotify module wants one to load; nothing is encrypted here
const pool = (await import('../utils/db.js')).default;
const { LASTFM_WORKS } = await import('../core/lastfm-status.js');
const { default: music } = await import('../commands/music/music.js');
const { buildIndex, resolve } = await import('../core/universal-commands.js');
const { slashJson, relPaths } = await import('../core/command-registration.js');
const { FEATURES, resolveBotMeta } = await import('../core/takeover-bots.js');
const { VARS2, SB_VARS } = await import('../services/certifried-bot/vars2.js');
const { up, down } = await import('../migrations/584_hide_lastfm_achievements.js');
const off = LASTFM_WORKS ? test.skip : test;

off('/music lastfm is not registered with Discord; typed, only unlink is left', () => {
    const registered = slashJson('music', music.data.toJSON(), music).options.map((o) => o.name);
    assert.ok(registered.includes('panel'), 'the rest of /music is there');
    assert.ok(!registered.includes('lastfm'));
    assert.deepEqual(relPaths(music.data.toJSON()).filter((p) => p.startsWith('lastfm')), ['lastfm unlink']);
    buildIndex({ commands: new Map([['music', music]]) });
    assert.deepEqual(resolve(['music', 'lastfm', 'profile']).subs, ['unlink']);
    assert.equal(resolve(['lastfm', 'unlink']).path, 'music lastfm unlink');
});

off('somebody whose Discord still lists it is told why; removing an old link works', async () => {
    const run = async (sub) => {
        const replies = [];
        const say = async (m) => { replies.push(m.content); };
        await music.execute({
            guildId: 'g', guild: { id: 'g' }, user: { id: '100000000000000001' }, member: { voice: {} }, client: {},
            options: { getSubcommandGroup: () => 'lastfm', getSubcommand: () => sub, getString: () => 'robin', getUser: () => null },
            reply: say, editReply: say, deferReply: async () => {},
        });
        return replies.at(-1);
    };
    const sql = [];
    pool.execute = async (q) => { sql.push(q); return [{ affectedRows: 1 }]; };
    for (const sub of ['link', 'profile', 'topartists']) assert.match(await run(sub), /switched off: Last\.fm no longer answers CertiFried without a paid plan/, sub);
    assert.deepEqual(sql, [], 'nothing is stored or asked');
    assert.match(await run('unlink'), /Successfully unlinked/);
    assert.match(sql[0], /DELETE FROM lastfm_accounts/);
});

off('the takeover plan says to keep .fmbot', () => {
    const bot = resolveBotMeta('356268235697553409', '.fmbot');
    assert.equal(bot.coverage, 'none');
    assert.match(bot.why, /Keep it/);
    assert.doesNotMatch(FEATURES.lastfm.replacement, /\/music/);
});

off('the stream bot does not offer it, but a text that uses it still works', () => {
    assert.ok(!VARS2.some(([name]) => name === 'lastfm'));
    assert.ok(SB_VARS.some(([name]) => name === 'lastfm.track'));
});

test('the two achievements that need Last.fm are hidden by the migration, and come back with it', async () => {
    const rows = [['music_lover', 0], ['scrobbler', 0], ['chatterbox', 0]].map(([achievement_key, is_hidden]) => ({ achievement_key, is_hidden }));
    const db = { query: async (q) => {
        const [, value, keys] = /^UPDATE achievements SET is_hidden = (\d) WHERE achievement_key IN \(([^)]+)\)$/.exec(q);
        for (const r of rows) if (keys.includes(`'${r.achievement_key}'`)) r.is_hidden = Number(value);
        return [{}];
    } };
    await up(db); await up(db);
    assert.deepEqual(rows.map((r) => r.is_hidden), [1, 1, 0]);
    await down(db);
    assert.deepEqual(rows.map((r) => r.is_hidden), [0, 0, 0]);
});
