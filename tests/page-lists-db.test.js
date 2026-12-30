import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import pool from '../utils/db.js';
import { restGuild, GUILD, OWNER, MANAGER, MEMBER, GENERAL, GAMES, STAFF, VOICE, VIP, HIGH, PINGABLE, MANAGER_ROLE } from './fixtures/rest-guild.js';

/*
 * GAME-21: rewards, community goals, tournaments, word game channels, Steam, emoji hunts, fishing contests, the server's tree and RPG
 * campaigns could only be run by typing. Here every button of their pages goes through the real API, the real managers (the ones the
 * commands use) and a real database. Discord is a stand-in made of discord.js's own objects (tests/fixtures/rest-guild.js).
 */
const TABLES = ['loyalty_rewards', 'community_goals', 'community_goal_payouts', 'tournaments', 'word_game_channels', 'word_game_sessions', 'steam_watchers',
    'emoji_hunts', 'emoji_hunt_leaderboard', 'fishing_tournaments', 'gat_trees', 'gat_contributors', 'dnd_campaigns', 'guild_feature_config'];
const HOUR = 3_600_000;
let d, server, changes = [];
const clean = async () => { for (const t of TABLES) await pool.query(`DELETE FROM \`${t}\` WHERE guild_id = ?`, [GUILD]); };
const minute = (ms) => Math.floor(ms / 60_000) * 60_000;
const iso = (ms) => new Date(ms).toISOString();

before(async () => {
    const { default: router } = await import('../dashboard/routes/api/features/feature-config.js');
    const app = express();
    app.use(express.json());
    app.use('/g/:guildId', (req, res, next) => {
        req.user = { id: req.get('x-user'), username: 'someone' };
        res.on('finish', () => { if (res.locals.changeSummary) changes.push(res.locals.changeSummary); });
        next();
    }, router);
    server = await new Promise((done) => { const s = app.listen(0, '127.0.0.1', () => done(s)); });
});
beforeEach(async () => {
    await clean();
    d = restGuild();
    globalThis.botManager = d.manager;
    changes = [];
    (await import('../core/feature-config.js')).invalidateGuild(GUILD);
});
after(async () => { await clean(); server.close(); await pool.end().catch(() => {}); });

const call = async (method, path, body, as = MANAGER) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/g/${GUILD}/${path}`, { method, headers: { 'Content-Type': 'application/json', 'x-user': as }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { code: res.status, ...(await res.json()) };
};
const good = async (...args) => { const r = await call(...args); assert.equal(r.success, true, `${args.slice(0, 2).join(' ')}: ${r.error}`); return r; };
const told = (channel) => d.posts.filter((p) => p.channel === channel);

test('a reward is added, changed and taken off, by somebody who could hand the role out', async () => {
    const add = (more, as) => call('POST', 'loyalty/rows', { name: 'Golden', cost: '500', reward_type: 'role', role_id: VIP, stock: '', description: '', ...more }, as);
    assert.equal((await add({ name: '  ' })).error, 'Fill in "Name" first.');
    assert.equal((await add({ role_id: '' })).error, 'Choose "Role" first.');
    assert.equal((await add({ cost: '0' })).error, 'Invalid value for: Cost (points) (1 to 1,000,000)');
    assert.match((await add({ role_id: MANAGER_ROLE })).error, /cannot be given/, 'nobody hands out the rank they have');
    assert.match((await add({ role_id: HIGH }, OWNER)).error, /cannot be given/, 'nor a role above the bot');

    const added = await good('POST', 'loyalty/rows', { name: 'Golden', cost: '500', reward_type: 'role', role_id: VIP, stock: '', description: '' });
    assert.match(added.message, /Members see it once loyalty points are switched on/);
    const [row] = added.rows;
    assert.deepEqual([row.name, row.state, row.facts, row.can], ['Golden', null, ['500 loyalty points', ['Gives ', { role: VIP }], null], ['edit', 'remove']]);

    // Coins now: an amount is needed, and the role goes.
    assert.equal((await call('PUT', `loyalty/rows/${row.id}`, { name: 'Purse', cost: '20', reward_type: 'coins', stock: '3' })).error, 'Fill in "How much" first.');
    const changed = await good('PUT', `loyalty/rows/${row.id}`, { name: 'Purse', cost: '20', reward_type: 'coins', role_id: VIP, amount: '100', stock: '0' });
    assert.deepEqual([changed.row.name, changed.row.state, changed.row.facts], ['Purse', ['Sold out', 'warn'], ['20 loyalty points', 'Gives 100 coins', '0 left']]);
    const [[stored]] = await pool.query('SELECT role_id, amount, enabled FROM loyalty_rewards WHERE id = ?', [row.id]);
    assert.deepEqual([stored.role_id, stored.amount], [null, 100], 'a field that is not shown is not kept either');

    assert.deepEqual((await good('DELETE', `loyalty/rows/${row.id}`)).rows, []);
    assert.equal((await call('DELETE', `loyalty/rows/${row.id}`)).code, 404);
    assert.deepEqual(changes, ['Added the reward "Golden" for 500 points', 'Changed the reward "Purse": 20 points', 'Removed the reward "Purse"']);
});

test('a role that is on a reward already may stay when somebody else changes the reward', async () => {
    const { addReward } = await import('../core/loyalty-manager.js');
    const vip = d.guild.roles.cache.get(VIP);
    vip.permissions = vip.permissions.add('BanMembers');   // more than the manager has
    const r = await addReward(d.guild, { name: 'VIP', cost: 5, type: 'role', roleId: VIP, createdBy: OWNER });
    const save = (role_id) => call('PUT', `loyalty/rows/${r.reward.id}`, { name: 'VIP', cost: '9', reward_type: 'role', role_id });
    assert.equal((await save(VIP)).success, true);
    await pool.query('UPDATE loyalty_rewards SET role_id = ? WHERE id = ?', [PINGABLE, r.reward.id]);
    assert.match((await save(VIP)).error, /permissions you do not have yourself \(Ban Members\)/);
});

test('a goal is posted, moved, changed, reached and taken off the list', async () => {
    const goal = (more = {}) => ({ title: 'Party', goal_type: 'custom', target_value: '10', ends_at: '', channel_id: GENERAL, coins: '', xp: '', role_id: '', description: '', ...more });
    assert.equal((await call('POST', 'communitygoals/rows', goal({ ends_at: iso(Date.now() - HOUR) }))).error, 'The deadline has to be in the future.');
    assert.equal((await call('POST', 'communitygoals/rows', goal({ goal_type: 'members', target_value: '5' }))).error, 'The server already has 40 members. Pick a higher target.');

    const ends = minute(Date.now() + 48 * HOUR);
    const added = await good('POST', 'communitygoals/rows', goal({ ends_at: iso(ends), coins: '50', role_id: VIP }));
    assert.equal(added.message, 'The goal runs and is posted in #general.');
    const [post] = told(GENERAL);
    assert.match(post.embeds[0].title, /Party/);
    assert.match(post.content, /New community goal/);
    const [row] = added.rows;
    assert.deepEqual([row.state, row.can, row.facts[0], row.values.ends_at], [['Running', 'ok'], ['stop', 'edit'], '0 of 10 points (0%)', ends]);
    assert.deepEqual(row.facts.at(-1), ['Everybody who helps gets ', '50 coins', ' and ', { role: VIP }]);

    const edit = (more) => call('PUT', `communitygoals/rows/${row.id}`, { title: 'Big party', target_value: '20', current_value: '4', ends_at: iso(ends), coins: '', xp: '', role_id: '', description: 'Bring cake', ...more });
    const changed = await edit();
    assert.deepEqual([changed.row?.name, changed.row?.facts[0]], ['Big party', '4 of 20 points (20%)'], changed.error);
    assert.match(post.embeds[0].description, /Bring cake/, 'its post follows');
    assert.equal((await edit({ target_value: '3' })).error, 'It stands at 4 already. Pick a higher target.');
    const done = await edit({ current_value: '20' });
    assert.equal(done.message, 'Saved. The goal is reached with that.');
    assert.doesNotMatch(post.content, /New/, 'a goal that is over is no new one');
    assert.deepEqual([done.row.state, done.row.can], [['Reached', 'ok'], ['remove']]);
    assert.equal((await edit({})).error, 'That cannot be done now. Reload the page.', 'a goal that is over stays as it is');
    assert.deepEqual((await good('DELETE', `communitygoals/rows/${row.id}`)).rows, []);

    const second = await good('POST', 'communitygoals/rows', goal({ title: 'Again' }));
    const stopped = await good('POST', `communitygoals/rows/${second.rows[0].id}/stop`);
    assert.deepEqual(stopped.rows[0].state, ['Cancelled', '']);
    assert.deepEqual(changes.slice(-2), ['Added the goal "Again": 10 points', 'Stopped the goal "Again"']);
});

test('a tournament: sign-ups open, Start waits for two players, it changes and ends', async () => {
    const T = await import('../core/tournament-manager.js');
    const form = { name: 'Cup', game: 'Chess', format: 'double', max_participants: '32', start_at: '', seeding: 'signup', channel_id: GAMES, prize_coins: '', prize_pool: '', rules: '' };
    assert.equal((await call('POST', 'tournaments/rows', { ...form, max_participants: '64' })).error, 'Double elimination takes 32 players at most.');
    const added = await good('POST', 'tournaments/rows', form);
    const [row] = added.rows;
    assert.deepEqual([added.message, row.name, row.state, row.can], ['Sign-ups are open in #games.', 'Cup (Chess)', ['Sign-ups open', 'info'], ['start', 'stop', 'edit']]);
    assert.deepEqual(row.facts.slice(0, 3), ['Double elimination', '0 of 32 players', 'Starts when you press Start']);

    assert.equal((await call('POST', `tournaments/rows/${row.id}/start`)).error, 'It needs two players to start, and nobody has signed up yet.');
    assert.equal((await T.getTournament(GUILD, row.id)).status, 'registration', 'pressing Start too early cancels nothing');
    for (const id of [MEMBER, OWNER]) assert.equal((await T.join(d.guild, await T.getTournament(GUILD, row.id), await d.guild.members.fetch(id))).ok, true);

    const starts = minute(Date.now() + 5 * HOUR);
    const edit = (more) => call('PUT', `tournaments/rows/${row.id}`, { name: 'Big Cup', game: '', max_participants: '8', start_at: iso(starts), seeding: 'random', prize_coins: '100', prize_pool: 'A mug', rules: 'Be kind', ...more });
    assert.equal((await edit({ max_participants: '40' })).error, 'Double elimination takes 2 to 32 players.');
    const changed = await edit();
    assert.deepEqual([changed.row?.name, changed.row?.facts[1], changed.row?.facts[2]], ['Big Cup', '2 of 8 players', ['Starts ', { at: starts }]], changed.error);

    const started = await good('POST', `tournaments/rows/${row.id}/start`);
    assert.deepEqual([started.rows[0].state, started.rows[0].can], [['Running', 'ok'], ['stop', 'edit']]);
    assert.ok(told(GAMES).some((p) => /bracket is live/.test(p.content)));
    const running = await edit({ name: 'Bigger Cup', max_participants: '2', start_at: '' });
    assert.deepEqual([running.row?.name, running.row?.values.max_participants], ['Bigger Cup', 8], 'who plays is settled once it runs');
    await good('POST', `tournaments/rows/${row.id}/stop`);
    assert.match(told(GAMES).at(-1).content, /has been cancelled by staff/);
    assert.deepEqual((await good('DELETE', `tournaments/rows/${row.id}`)).rows, []);
    const [[left]] = await pool.query('SELECT (SELECT COUNT(*) FROM tournament_matches WHERE tournament_id = ?) + (SELECT COUNT(*) FROM tournament_participants WHERE tournament_id = ?) AS n', [row.id, row.id]);
    assert.equal(Number(left.n), 0);
});

test('a word game gets a channel, is changed for another one and switched off', async () => {
    const { getSessionByChannel } = await import('../core/word-game-manager.js');
    const { validateMove } = await import('../core/games/one-word-story.js');
    const added = await good('POST', 'wordgames/rows', { channel_id: GAMES, game_type: 'one_word_story' });
    assert.equal(getSessionByChannel(GAMES).mode, 'persistent', 'the game runs in the process of the bot');
    assert.match(told(GAMES)[0].content, /One Word Story.*live here/s);
    assert.deepEqual([added.rows[0].name, added.rows[0].facts, added.rows[0].can], [{ channel: GAMES }, ['One Word Story', '0 words so far'], ['finish', 'edit', 'remove']]);
    assert.equal((await call('POST', 'wordgames/rows', { channel_id: GAMES, game_type: 'coordle' })).error, 'A word game is already active in #games.');
    assert.equal((await call('POST', `wordgames/rows/${GAMES}/finish`)).error, 'This story is still empty.');

    const session = getSessionByChannel(GAMES);
    ['Once', 'upon', 'a', 'time.'].forEach((w, i) => { session.state = validateMove(w, session.state, { authorId: i % 2 ? MEMBER : OWNER }).nextState; });
    await good('POST', `wordgames/rows/${GAMES}/finish`);
    assert.ok(told(GAMES).some((p) => p.embeds[0]?.description === 'Once upon a time.'), 'the story is posted where it was written');
    assert.equal(getSessionByChannel(GAMES).state.words.length, 0);

    const other = await good('PUT', `wordgames/rows/${GAMES}`, { game_type: 'last_letter' });
    assert.deepEqual([other.row.facts[0], getSessionByChannel(GAMES).gameType], ['Last Letter', 'last_letter']);
    assert.deepEqual((await good('DELETE', `wordgames/rows/${GAMES}`)).rows, []);
    assert.equal(getSessionByChannel(GAMES), null);
    assert.match(told(GAMES).at(-1).content, /Last Letter ended/);
});

test('Steam: a name that fits several games is asked back, and a watcher is moved, paused and removed', async (t) => {
    const { default: Steam } = await import('../utils/services/steam-api.js');
    t.mock.method(Steam.prototype, 'searchApps', async (q) => (q === 'Portal' ? [{ app_id: 400, name: 'Portal' }, { app_id: 620, name: 'Portal 2' }] : []));
    t.mock.method(Steam.prototype, 'getAppDetails', async (id) => ({ 620: { name: 'Portal 2' } })[id] || null);
    const add = (more) => call('POST', 'steam-watch/rows', { watcher_type: 'app_news', game: 'Portal', discord_channel_id: GAMES, mention_role_ids: [], ...more });
    const several = await add();
    assert.deepEqual([several.error, several.choices?.game], ['Several games have that name. Pick the one you mean.', [{ value: '400', label: 'Portal (400)' }, { value: '620', label: 'Portal 2 (620)' }]]);
    assert.match((await add({ game: 'Nothing' })).error, /Steam knows no game called "Nothing"/);
    const added = await add({ game: '620' });
    assert.deepEqual([added.rows?.[0].name, added.rows?.[0].facts], ['Portal 2', ['News', ['Posts in ', { channel: GAMES }], null, 'Nothing posted yet']], added.error);
    assert.equal((await add({ game: '620' })).error, 'That channel gets this already.');
    assert.equal((await add({ watcher_type: 'free_promotions', game: '' })).success, true, 'nothing to name for all of Steam');
    assert.equal((await add({ watcher_type: 'free_promotions' })).error, 'That channel gets this already.');

    const id = added.rows[0].id;
    await pool.query('UPDATE steam_watchers SET mention_user_ids = ? WHERE id = ?', [JSON.stringify([MEMBER]), id]);
    const moved = await good('PUT', `steam-watch/rows/${id}`, { discord_channel_id: GENERAL, mention_role_ids: [PINGABLE], is_enabled: false });
    assert.deepEqual([moved.row.state, moved.row.facts[1], moved.row.facts[2]], [['Paused', 'warn'], ['Posts in ', { channel: GENERAL }], ['Pings ', { role: PINGABLE }, ', ', { user: MEMBER }]], 'members it pings are left alone');
    await good('DELETE', `steam-watch/rows/${id}`);
    assert.deepEqual(changes, ['Added Portal 2 (news updates) in #games', 'Added Free Promotions (free promotions) in #games', 'Changed Portal 2: paused', 'Removed Portal 2']);
});

test('an emoji hunt is started, one at a time, stopped and cleared', async () => {
    for (let i = 0; i < 6; i++) d.say(GAMES, `message ${i}`);
    const form = { channels: [GAMES], announce_channel_id: GENERAL, emoji: '🍀', count: '2', minutes: '30' };
    const added = await good('POST', 'emojihunt/rows', form);
    const [row] = added.rows;
    assert.deepEqual([row.name, row.state, row.can, row.facts[0]], ['Hunt 1', ['Running', 'ok'], ['stop'], '0 of 2 🍀 found']);
    assert.match(told(GENERAL)[0].embeds[0].title, /Emoji Hunt #1 has begun/);
    assert.equal(added.addOff, 'One hunt at a time: stop this one before you start the next.');
    assert.equal((await call('POST', 'emojihunt/rows', form)).error, added.addOff);
    const stopped = await good('POST', `emojihunt/rows/${row.id}/stop`);
    assert.deepEqual([stopped.rows[0].state, stopped.rows[0].can, stopped.addOff], [['Over', ''], ['clear'], null]);
    assert.match(told(GENERAL).at(-1).embeds[0].title, /results/);
    assert.match((await good('POST', `emojihunt/rows/${row.id}/clear`)).message, /^Cleared the emoji from/);
    assert.equal((await call('POST', 'emojihunt/rows', { ...form, channels: [] })).error, 'Choose "Hide emoji in" first.');
    const page = await call('GET', 'emojihunt');
    assert.deepEqual([page.spec.board.title, page.boardRows], ['All-time hunters', []]);
});

test('a fishing contest is announced, changed, stopped and paid as if its time were up', async () => {
    const { endDueTournaments } = await import('../core/fishing-manager.js');
    const added = await good('POST', 'fishing/rows', { type: 'most', minutes: '60', prize: '3000', entry_fee: '0', channel_id: GAMES });
    const [row] = added.rows;
    assert.deepEqual([row.name, row.state, row.can], ['Most fish', ['Running', 'ok'], ['stop', 'edit']]);
    assert.match(told(GAMES)[0].embeds[0].title, /Fishing Tournament started/);
    const ends = minute(Date.now() + 2 * HOUR);
    const changed = await good('PUT', `fishing/rows/${row.id}`, { ends_at: iso(ends), prize: '5000' });
    assert.deepEqual([changed.row.facts[0], changed.row.values.ends_at], ['Prize 5,000 fishcoins', ends]);
    assert.equal((await call('PUT', `fishing/rows/${row.id}`, { ends_at: iso(Date.now() + 30 * HOUR), prize: '5000' })).error, 'It can end any time from now to 24 hours ahead.');
    const stopped = await good('POST', `fishing/rows/${row.id}/stop`);
    assert.deepEqual([stopped.rows[0].state, stopped.rows[0].can], [['Ending', 'info'], []], 'the job pays and posts within a minute');
    assert.ok((await endDueTournaments()).some((e) => e.tournament.id === row.id));
    assert.deepEqual((await good('DELETE', `fishing/rows/${row.id}`)).rows, []);
});

test('the tree is planted, posted, renamed and chopped', async () => {
    assert.match((await call('POST', 'growtree/rows', { name: 'Bad/name', height: '', channel_id: GAMES })).error, /letters, numbers/);
    const added = await good('POST', 'growtree/rows', { name: 'Old Maple', height: '12', channel_id: GAMES });
    assert.match(told(GAMES)[0].content, /picks up where it left off, at \*\*12ft/);
    assert.deepEqual([added.rows[0].name, added.rows[0].facts[0], added.rows[0].can], ['Old Maple', '12 ft tall', ['post', 'edit', 'remove']]);
    assert.equal(added.addOff, 'A server has one tree.');
    await good('POST', `growtree/rows/${GUILD}/post`, { channel_id: GENERAL });
    assert.equal(told(GENERAL).length, 1);
    assert.equal((await good('PUT', `growtree/rows/${GUILD}`, { name: 'Young Oak' })).row.name, 'Young Oak');
    assert.deepEqual((await good('DELETE', `growtree/rows/${GUILD}`)).rows, []);
});

test('a campaign waits for its players, is changed and ended', async () => {
    const C = (await import('../core/rpg-campaign-manager.js')).default;
    await pool.query("INSERT IGNORE INTO dnd_campaign_modules (module_id, module_name, min_level, max_level, setting, is_active) VALUES ('page-lists-test', 'The Test Mine', 1, 5, 'Sword Coast', 1)");
    try {
        const page = await call('GET', 'rpg-campaigns');
        const adventures = page.spec.listEdit.find((f) => f.key === 'adventure').options;
        assert.equal(adventures[0].value, '', 'none is a choice too');
        assert.ok(adventures.some((a) => a.label === 'The Test Mine (levels 1 to 5)'), 'the adventures come from the database');
        const form = { name: 'Friday night', adventure: 'page-lists-test', theme: 'horror', difficulty: 'hard', ai_personality: 'gritty', max_players: '6' };
        assert.equal((await call('POST', 'rpg-campaigns/rows', { ...form, adventure: 'narnia' })).error, 'Invalid value for: Adventure');
        const [row] = (await good('POST', 'rpg-campaigns/rows', form)).rows;
        assert.deepEqual([row.name, row.state, row.facts.slice(1, 3), row.can], ['Friday night', ['Not played yet', 'info'], ['The Test Mine', '0 of 6 players'], ['edit', 'stop']]);
        const made = await C.getCampaign(row.id);
        assert.deepEqual([made.campaign_type, made.setting, made.ai_personality], ['official', 'Sword Coast', 'gritty']);
        const again = await good('POST', 'rpg-campaigns/rows', { ...form, name: 'Saturday', adventure: '', setting: 'Eberron' });
        assert.equal(again.rows.length, 2, 'whoever adds them is in none of them, so there can be several');
        const changed = await good('PUT', `rpg-campaigns/rows/${row.id}`, { ...form, name: 'Friday', max_players: '3' });
        assert.deepEqual([changed.row.name, changed.row.facts[2]], ['Friday', '0 of 3 players']);
        assert.deepEqual((await good('POST', `rpg-campaigns/rows/${row.id}/stop`)).rows.map((r) => r.name), ['Saturday']);
    } finally {
        await pool.query("DELETE FROM dnd_campaign_modules WHERE module_id = 'page-lists-test'");
    }
});

test('the bot posts and pings nothing the person could not: channels, roles and other servers', async () => {
    const goal = (channel_id, as) => call('POST', 'communitygoals/rows', { title: 'x', goal_type: 'custom', target_value: '5', channel_id }, as);
    assert.equal((await goal(STAFF)).error, 'You cannot write in #staff yourself, so the bot does not post there for you.');
    assert.equal((await goal(STAFF, OWNER)).success, true);
    assert.equal((await goal(VOICE)).error, 'Invalid value for: Post it in');
    assert.equal((await goal('300000000000009999')).error, 'Invalid value for: Post it in', 'a channel of another server');
    assert.equal((await goal('')).error, 'Choose "Post it in" first.');
    const watch = (mention_role_ids, as) => call('POST', 'steam-watch/rows', { watcher_type: 'valve_news', discord_channel_id: GAMES, mention_role_ids }, as);
    assert.match((await watch([VIP])).error, /^You cannot ping @VIP yourself/);
    const [row] = (await good('POST', 'steam-watch/rows', { watcher_type: 'valve_news', discord_channel_id: GAMES, mention_role_ids: [PINGABLE] })).rows;
    await good('DELETE', `steam-watch/rows/${row.id}`);
    assert.equal((await watch([VIP], OWNER)).success, true);
});

test('what somebody typed is on the page, and what was started on the page is stopped by typing', async (t) => {
    const { default: Steam } = await import('../utils/services/steam-api.js');
    t.mock.method(Steam.prototype, 'getAppDetails', async () => ({ name: 'Portal 2' }));
    const channel = d.guild.channels.cache.get(GAMES);
    const typed = async (command, group, sub, options) => {
        const said = [];
        const get = (name) => options?.[name] ?? null;
        const member = await d.guild.members.fetch(OWNER);
        const i = {
            guild: d.guild, guildId: GUILD, channel, channelId: GAMES, client: d.client, user: { id: OWNER }, member, memberPermissions: member.permissions,
            deferred: false, replied: false, deferReply: async () => { i.deferred = true; }, reply: async (p) => { said.push(p); }, editReply: async (p) => { said.push(p); }, followUp: async (p) => { said.push(p); },
            options: { getSubcommandGroup: () => group, getSubcommand: () => sub, getString: get, getInteger: get, getBoolean: get, getChannel: get, getRole: get, getUser: get },
        };
        await (await import(`../commands/${command}.js`)).default.execute(i);
        return said;
    };
    await typed('games/fish', 'tournament', 'start', { type: 'biggest', minutes: 30, prize: 700 });
    const [contest] = (await call('GET', 'fishing')).rows;
    assert.deepEqual([contest.name, contest.facts[0], contest.can], ['Biggest catch', 'Prize 700 fishcoins', ['stop', 'edit']]);
    assert.match((await typed('games/fish', 'tournament', 'stop'))[0].content, /ends now/);
    assert.deepEqual((await call('GET', 'fishing')).rows[0].state, ['Ending', 'info']);

    await typed('info/media', 'steam', 'watch', { app: '620', type: 'app_price', channel });
    const [watched] = (await call('GET', 'steam-watch')).rows;
    assert.deepEqual([watched.name, watched.facts[0]], ['Portal 2', 'Price changes']);
    assert.match((await typed('info/media', 'steam', 'unwatch', { 'watcher-id': watched.id }))[0].content, /Removed watcher for \*\*Portal 2/);
    assert.deepEqual((await call('GET', 'steam-watch')).rows, []);

    await good('POST', 'wordgames/rows', { channel_id: GAMES, game_type: 'last_letter' });
    assert.match(String(await typed('games/wordgame', 'lastletter', 'disable', { channel })), /unbound from/);
    assert.deepEqual((await call('GET', 'wordgames')).rows, []);
});

test('nothing is started while the feature is switched off', async () => {
    const { setConfig } = await import('../core/feature-config.js');
    await setConfig('communitygoals', GUILD, { enabled: 0 }, OWNER);
    const r = await call('POST', 'communitygoals/rows', { title: 'x', goal_type: 'custom', target_value: '5', channel_id: GAMES });
    assert.match(r.error, /^Community Goals is switched off in this server\. Switch it on at the top of this page/);
    assert.equal(d.posts.length, 0);
});

test('a page of another process hands the button to the bot, and says so when the bot is away', async () => {
    const { rpcHandlers } = await import('../core/bot-bridge/server.js');
    const owner = rpcHandlers(d.manager);
    const asked = [];
    const remote = Object.assign(Object.create(d.client), { isRemote: true });
    const wire = (x) => JSON.parse(JSON.stringify(x));
    globalThis.botManager = {
        getClientForGuild: () => remote, getLocalClientForGuild: () => null, guildBotMapping: new Map(),
        remoteRpc: async (method, args, key) => { asked.push([method, key, args[0].key, args[0].op]); return wire(await owner[method](...wire(args))); },
    };
    const added = await good('POST', 'growtree/rows', { name: 'Far Pine', height: '', channel_id: GAMES });
    assert.deepEqual(asked, [['lists.run', 'default', 'tree', 'add']]);
    assert.equal(added.rows[0].name, 'Far Pine');
    assert.equal((await call('POST', 'growtree/rows', { name: 'Far Pine', height: '', channel_id: GAMES })).error, 'A server has one tree.');

    globalThis.botManager.remoteRpc = async () => { throw new Error('connect ECONNREFUSED'); };
    assert.equal((await call('POST', `growtree/rows/${GUILD}/post`, { channel_id: GAMES })).error, 'The bot cannot be reached right now. Try again in a minute.');
    assert.equal((await good('POST', 'loyalty/rows', { name: 'Hug', cost: '5', reward_type: 'custom' })).rows.length, 1, 'what is only in the database does not need the bot');
});
