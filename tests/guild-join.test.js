/**
 * A bot joins a server, or finds itself in one when the process starts (events/guildCreate.js), and leaves one
 * (events/guildDelete.js). This runs for every server at every start, so each rule here is about NOT doing
 * something on a guess:
 *
 *   - the shortcuts of a server cannot be read: its command list is not sent (the list replaces the whole
 *     menu, and one without the shortcuts would take them out);
 *   - "was this server here before" cannot be read: not known, so no install notice;
 *   - guild_bot_mapping: a join never takes a server from a custom bot that serves it, takes it from one that
 *     has gone, and a leave changes nothing (a bot is only started when it has a row);
 *   - a server that became this bot's is on the bot's own list at once, so the command pass that runs every
 *     five minutes registers for it;
 *   - the guide: one for a server, whoever starts first, and a new one only where there is none to keep.
 *
 * No database and no Discord: pool.execute / pool.query are fakes, and the one request the handler sends
 * (the command list) is caught at REST.prototype.put.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection, REST } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import * as mappingModule from '../core/custom-bot-mapping.js';
import { orientationOnJoin, STALE_CLAIM_MINUTES } from '../core/orientation-manager.js';
import { reconcileShortcuts } from '../core/guild-shortcuts.js';
import botManager from '../core/bot-manager.js';
import takeoverCommand from '../commands/admin/takeover.js';
import guildCreate from '../events/guildCreate.js';
import guildDelete from '../events/guildDelete.js';

const { mapOnJoin } = mappingModule;
const G = '100000000000000001';
const BOT = '200000000000000001';
const OTHER = '200000000000000002';
const OWNER = '300000000000000001';

const real = { execute: pool.execute, query: pool.query, put: REST.prototype.put, log: { warn: logger.warn, info: logger.info, error: logger.error, debug: logger.debug }, manager: global.botManager };
after(async () => {
    pool.execute = real.execute; pool.query = real.query; REST.prototype.put = real.put; Object.assign(logger, real.log); global.botManager = real.manager;
    await pool.end().catch(() => {});
});

let sent; let puts; let logged;
/** `answer(q, params)` → rows / a result, or throws. Everything it does not answer is an empty result. */
function db(answer = () => undefined) {
    sent = [];
    pool.execute = pool.query = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        sent.push([q, params]);
        const out = await answer(q, params);
        if (out === undefined) return [/^(SELECT|SHOW)/i.test(q) ? [] : { affectedRows: 1 }, []];
        return [out, []];
    };
}
const wrote = (re) => sent.filter(([q]) => re.test(q));
beforeEach(() => {
    puts = []; logged = [];
    REST.prototype.put = async function put(route, options) { puts.push({ route, names: options.body.map((c) => c.name) }); return []; };
    for (const level of ['warn', 'info', 'error', 'debug']) logger[level] = (msg, meta) => { logged.push(`${level}: ${msg}${meta ? ` ${JSON.stringify(meta)}` : ''}`); };
    global.botManager = undefined;
    db();
});
const said = (re) => logged.filter((l) => re.test(l));
const settle = () => new Promise((r) => setTimeout(r, 25));

// ── guild_bot_mapping ──

/** A stand-in table of one row, with the statements the helper sends. */
function mappingTable(row, { customBots = [OTHER], updateHits = 1 } = {}) {
    const t = { row: row ? { ...row } : null, writes: [] };
    t.db = {
        execute: async (sql, params) => {
            const q = String(sql).replace(/\s+/g, ' ').trim();
            if (/^SELECT bot_id FROM guild_bot_mapping WHERE guild_id = \?$/.test(q)) return [t.row ? [{ bot_id: t.row.bot_id }] : []];
            if (/^SELECT bot_id FROM custom_bots WHERE bot_id = \? LIMIT 1$/.test(q)) return [customBots.includes(params[0]) ? [{ bot_id: params[0] }] : []];
            t.writes.push(q);
            if (/^INSERT INTO guild_bot_mapping .* ON DUPLICATE KEY UPDATE guild_id = guild_id$/.test(q)) { t.row ??= { bot_id: params[1], assigned_by: params[2] }; return [{ affectedRows: 1 }]; }
            if (/^UPDATE guild_bot_mapping SET bot_id = \?, assigned_at = NOW\(\), assigned_by = \? WHERE guild_id = \? AND bot_id = \?$/.test(q)) {
                if (!updateHits || t.row.bot_id !== params[3]) return [{ affectedRows: 0 }];
                t.row = { bot_id: params[0], assigned_by: params[1] };
                return [{ affectedRows: 1 }];
            }
            if (/^DELETE FROM guild_bot_mapping WHERE guild_id = \? AND bot_id = \?$/.test(q)) {
                if (t.row?.bot_id !== params[1]) return [{ affectedRows: 0 }];
                t.row = null;
                return [{ affectedRows: 1 }];
            }
            throw new Error(`not a statement of this helper: ${q}`);
        },
    };
    return t;
}
const running = (botId, guilds, ready = true) => [botId, { isReady: () => ready, guilds: { cache: new Map(guilds.map((g) => [g, {}])) } }];

test('a custom bot joins: the row is made once, and is not written again at every start', async () => {
    const fresh = mappingTable(null);
    assert.deepEqual(await mapOnJoin(G, BOT, OWNER, { db: fresh.db, manager: null }), { state: 'mapped', holder: BOT, took: null });
    assert.deepEqual(fresh.row, { bot_id: BOT, assigned_by: OWNER });

    // The same bot at the next start, and the one after: nothing is written (assigned_at was rewritten each time).
    const own = mappingTable({ bot_id: BOT });
    for (let i = 0; i < 3; i++) assert.equal((await mapOnJoin(G, BOT, OWNER, { db: own.db, manager: null })).state, 'mapped');
    assert.deepEqual(own.writes, []);
});

test('a custom bot joins a server another custom bot serves: nothing is taken', async () => {
    // The other bot is running and in the server.
    const served = mappingTable({ bot_id: OTHER });
    assert.deepEqual(await mapOnJoin(G, BOT, OWNER, { db: served.db, manager: { clients: new Map([running(OTHER, [G])]) } }), { state: 'other', holder: OTHER, took: null });
    assert.deepEqual([served.writes, served.row.bot_id], [[], OTHER]);
    // A bot in another process of ours is asked there.
    const remote = mappingTable({ bot_id: OTHER });
    assert.equal((await mapOnJoin(G, BOT, OWNER, { db: remote.db, manager: { clients: new Map(), remoteClients: new Map([running(OTHER, [G])]) } })).state, 'other');
});

test('a holder this process cannot ask: Discord is asked whether it is still a member', async () => {
    const asked = [];
    const guildSaying = (answer) => ({ id: G, members: { fetch: async (q) => { asked.push(q); return answer(); } } });
    const refusing = (code, message) => () => { throw Object.assign(new Error(message), { code }); };
    // Not started here, in another process, or not ready: the three ways a holder "cannot be asked".
    const managers = [null, { clients: new Map() }, { clients: new Map([running(OTHER, [], false)]) }];

    // Unknown Member: the holder has gone, and the newcomer takes the server (it got no mapping and no commands).
    for (const manager of managers) {
        const t = mappingTable({ bot_id: OTHER });
        assert.deepEqual(await mapOnJoin(G, BOT, OWNER, { db: t.db, manager, guild: guildSaying(refusing(10007, 'Unknown Member')) }), { state: 'mapped', holder: BOT, took: OTHER });
        assert.equal(t.row.bot_id, BOT);
    }
    assert.deepEqual(asked[0], { user: OTHER, force: true }, 'asked about the holder, past the cache');
    const noUser = mappingTable({ bot_id: OTHER });
    assert.equal((await mapOnJoin(G, BOT, OWNER, { db: noUser.db, manager: null, guild: guildSaying(refusing(10013, 'Unknown User')) })).took, OTHER);

    // Still a member: the server stays the holder's.
    const member = mappingTable({ bot_id: OTHER });
    assert.deepEqual(await mapOnJoin(G, BOT, OWNER, { db: member.db, manager: null, guild: guildSaying(() => ({ id: OTHER })) }), { state: 'other', holder: OTHER, took: null });
    assert.deepEqual(member.writes, []);

    // Any other answer is "not known", and not known keeps the row.
    for (const answer of [refusing(50001, 'Missing Access'), refusing(undefined, 'read ECONNRESET'), refusing(500, 'Internal Server Error')]) {
        const t = mappingTable({ bot_id: OTHER });
        assert.equal((await mapOnJoin(G, BOT, OWNER, { db: t.db, manager: null, guild: guildSaying(answer) })).state, 'other');
        assert.deepEqual(t.writes, []);
    }
    // Nobody to ask at all.
    const alone = mappingTable({ bot_id: OTHER });
    assert.equal((await mapOnJoin(G, BOT, OWNER, { db: alone.db, manager: null })).state, 'other');

    // A holder that runs here and is in the server is not asked about: this process knows.
    asked.length = 0;
    const local = mappingTable({ bot_id: OTHER });
    await mapOnJoin(G, BOT, OWNER, { db: local.db, manager: { clients: new Map([running(OTHER, [G])]) }, guild: guildSaying(refusing(10007, 'Unknown Member')) });
    assert.deepEqual([asked.length, local.row.bot_id], [0, OTHER]);
});

test('a row of a bot that has gone is taken over, and only then', async () => {
    // Running, and not in the server.
    const left = mappingTable({ bot_id: OTHER });
    assert.deepEqual(await mapOnJoin(G, BOT, OWNER, { db: left.db, manager: { clients: new Map([running(OTHER, ['100000000000000009'])]) } }), { state: 'mapped', holder: BOT, took: OTHER });
    assert.equal(left.row.bot_id, BOT);
    // No longer a custom bot at all.
    const deleted = mappingTable({ bot_id: OTHER }, { customBots: [] });
    assert.equal((await mapOnJoin(G, BOT, OWNER, { db: deleted.db, manager: null })).took, OTHER);
    // The row changed hands in between: the update names the bot it takes from, finds nothing, and says so.
    const raced = mappingTable({ bot_id: OTHER }, { customBots: [], updateHits: 0 });
    assert.deepEqual(await mapOnJoin(G, BOT, OWNER, { db: raced.db, manager: null }), { state: 'other', holder: OTHER, took: null });
});

test('a server that is this bot\'s is on the bot\'s list and in the manager\'s table at once', async () => {
    const memory = () => ({ manager: { guildBotMapping: new Map() }, client: { assignedGuilds: ['100000000000000009'] } });

    // Made now, found as its own, taken from a bot that has gone: each is "this bot's".
    for (const [row, opts] of [[null, {}], [{ bot_id: BOT }, {}], [{ bot_id: OTHER }, { customBots: [] }]]) {
        const t = mappingTable(row, opts);
        const m = memory();
        assert.equal((await mapOnJoin(G, BOT, OWNER, { db: t.db, ...m })).state, 'mapped');
        assert.deepEqual(m.client.assignedGuilds, ['100000000000000009', G]);
        assert.equal(m.manager.guildBotMapping.get(G), BOT);
        // The next start finds it there: once in the list, not twice.
        await mapOnJoin(G, BOT, OWNER, { db: t.db, ...m });
        assert.deepEqual(m.client.assignedGuilds, ['100000000000000009', G]);
    }
    // Another bot's server is not put on this bot's list.
    const t = mappingTable({ bot_id: OTHER });
    const m = memory();
    m.manager.guildBotMapping.set(G, OTHER);
    assert.equal((await mapOnJoin(G, BOT, OWNER, { db: t.db, ...m })).state, 'other');
    assert.deepEqual([m.client.assignedGuilds, m.manager.guildBotMapping.get(G)], [['100000000000000009'], OTHER]);

    assert.deepEqual(Object.keys(mappingModule).sort(), ['default', 'mapOnJoin'], 'and nothing here takes a row away on a leave');
});

// ── the events ──

function guildOf({ custom = true, channels = [] } = {}) {
    const me = { id: BOT };
    const guild = {
        id: G, name: 'A server', memberCount: 12, ownerId: OWNER, icon: null, iconURL: () => null,
        members: { me },
        channels: { cache: new Collection(channels.map((c) => [c.id, c])), fetch: async (id) => guild.channels.cache.get(id) ?? null },
        client: {
            botName: 'Test bot', botId: custom ? BOT : undefined, isDefaultBot: !custom, token: 'not-a-token',
            user: { id: BOT, username: 'test', displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png' }, assignedGuilds: custom ? [] : undefined,
            isReady: () => false, commands: new Map([['takeover', takeoverCommand]]), guilds: { cache: new Map() },   // a real command: the list is built by the real rules
        },
    };
    guild.client.guilds.cache.set(G, guild);
    return guild;
}
const HERE_BEFORE = (q) => (/^SELECT left_at FROM guilds/.test(q) ? [{ left_at: null }] : undefined);
const MINE = (q) => (/^SELECT bot_id FROM guild_bot_mapping/.test(q) ? [{ bot_id: BOT }] : undefined);
const noOrientation = (q) => (/FROM orientation_config/.test(q) ? [{ channel_id: '1', message_id: null, stale: 0 }] : undefined);
const first = (...answers) => (q, p) => { for (const a of answers) { const out = a(q, p); if (out !== undefined) return out; } return undefined; };

test('join: the shortcuts cannot be read, so the command list is not sent', async () => {
    db(first(HERE_BEFORE, MINE, noOrientation, (q) => { if (/guild_command_restrictions/.test(q)) throw new Error('Connection lost: The server closed the connection.'); }));
    await guildCreate.execute(guildOf());
    assert.deepEqual(puts, [], 'no PUT: it would have replaced the menu with a list that has no shortcuts in it');
    assert.equal(said(/^warn: \[GuildCreate\] bot \d+: the shortcuts of \d+ could not be read, so its commands are left as they are; the bot manager tries again: Connection lost/).length, 1);
    assert.deepEqual(said(/Failed to auto-deploy|Auto-deployed/), [], 'left out on purpose: not reported as a failed registration, and not as done');
    assert.deepEqual(wrote(/command_deploy_hashes/), [], 'nothing is recorded as registered, so the bot manager does it at its next pass');

});

test('a server whose shortcuts could not be read at the join gets its commands from the five-minute pass', async () => {
    // The real pass (core/guild-shortcuts.js) and the real registration (core/bot-manager.js), on a manager that
    // holds one custom bot. What only a server has (a local file) and the main bot's side are left out.
    const guild = guildOf();
    const manager = Object.assign(Object.create(Object.getPrototypeOf(botManager)), {
        clients: new Map([[BOT, guild.client]]), remoteClients: new Map(), guildBotMapping: new Map(), guildOnlyCommands: () => [], hideDefaultBotCommandsInGuilds: async () => {}, getDefaultClient: () => null,
    });
    global.botManager = manager;
    let readable = false;
    const hashes = new Map();
    db((q, p) => {
        if (/guild_command_restrictions/.test(q) && !readable) throw new Error('Connection lost: The server closed the connection.');
        if (/^SELECT left_at FROM guilds/.test(q)) return [{ left_at: null }];
        if (/^SELECT hash, blocked_until FROM command_deploy_hashes/.test(q)) return hashes.has(p[1]) ? [{ hash: hashes.get(p[1]), blocked_until: null }] : [];
        if (/^INSERT INTO command_deploy_hashes/.test(q)) { hashes.set(p[1], p[2]); return { affectedRows: 1 }; }
        return noOrientation(q);
    });

    // The join, while the database drops the read: the server is this bot's, and nothing is sent.
    await guildCreate.execute(guild);
    assert.deepEqual(puts, []);
    assert.deepEqual(guild.client.assignedGuilds, [G], 'on the bot\'s list, which the pass goes through');
    assert.equal(manager.guildBotMapping.get(G), BOT);

    // The pass while the read still fails: still nothing sent, and nothing recorded as done.
    await reconcileShortcuts(manager);
    assert.deepEqual([puts, hashes.size], [[], 0]);
    assert.equal(said(/reconcile failed: Connection lost/).length, 1);

    // The pass once it can be read: the server gets its list.
    readable = true;
    await reconcileShortcuts(manager);
    assert.equal(puts.length, 1, logged.filter((l) => /^(warn|error)/.test(l)).join('\n'));
    assert.equal(puts[0].route, `/applications/${BOT}/guilds/${G}/commands`);
    assert.deepEqual(puts[0].names, ['takeover']);
    assert.equal(hashes.size, 1, 'and it is recorded');

    // And the pass after that has nothing to do.
    await reconcileShortcuts(manager);
    assert.equal(puts.length, 1);
});

test('a server joined while running, with nothing in the way, is on the list for the pass as well', async () => {
    const guild = guildOf();
    global.botManager = { clients: new Map([[BOT, guild.client]]), guildBotMapping: new Map() };
    db(first(HERE_BEFORE, noOrientation));
    await guildCreate.execute(guild);
    assert.deepEqual(guild.client.assignedGuilds, [G]);
    assert.equal(global.botManager.guildBotMapping.get(G), BOT);
    // The bridge hands both to the other processes (core/bot-bridge/server.js reads them from here).
});

test('join: with the shortcuts read, the list is sent as before', async (t) => {
    db(first(HERE_BEFORE, MINE, noOrientation));
    await guildCreate.execute(guildOf());
    // The per-server extras come from a local file that a checkout does not have (cf-jellyfin/guild-config.db).
    if (said(/Failed to auto-deploy/).length) {
        assert.deepEqual(puts, [], 'a list that could not be built is not sent either');
        t.diagnostic('the local settings file of the per-server extras is not here: the sending itself was not run');
        return;
    }
    assert.equal(puts.length, 1);
    assert.equal(puts[0].route, `/applications/${BOT}/guilds/${G}/commands`);
    assert.deepEqual(puts[0].names, ['takeover']);
});

test('join: a custom bot in a server another custom bot serves gets no list and takes nothing', async () => {
    global.botManager = { clients: new Map([running(OTHER, [G])]) };
    db(first(HERE_BEFORE, noOrientation, (q) => (/^SELECT bot_id FROM guild_bot_mapping/.test(q) ? [{ bot_id: OTHER }] : undefined)));
    await guildCreate.execute(guildOf());
    assert.deepEqual(puts, []);
    assert.deepEqual(wrote(/^(INSERT INTO|UPDATE|DELETE FROM) guild_bot_mapping/), [], 'the row of the bot that serves the server is not touched');
    assert.equal(said(/^warn: \[GuildCreate\] Custom bot \d+ is in \d+, which custom bot \d+ serves\. Nothing was changed/).length, 1);
    assert.deepEqual(said(/Failed to auto-deploy/), []);
});

test('join: the main bot never touches the mapping or sends a list from here', async () => {
    db(first(HERE_BEFORE, noOrientation));
    await guildCreate.execute(guildOf({ custom: false }));
    assert.deepEqual(wrote(/guild_bot_mapping/), []);
    assert.deepEqual(puts, []);
});

test('join: "was it here before" cannot be read: not known, and no notice on a guess', async () => {
    const noticed = () => said(/OwnerInstallDM/).length + asked.length;
    let asked = [];
    const manager = () => ({ clients: new Map(), getDefaultClient: () => { asked.push(1); return null; } });

    // Control: no row at all is a new install, and the notice is started.
    global.botManager = manager();
    db(first(noOrientation));
    await guildCreate.execute(guildOf({ custom: false }));
    await settle();
    assert.ok(noticed() > 0, 'a server never seen before is announced');

    // The read fails, twice.
    asked = []; logged = [];
    global.botManager = manager();
    let reads = 0;
    db(first(noOrientation, (q) => { if (/^SELECT left_at FROM guilds/.test(q)) { reads++; throw new Error('Pool is closed.'); } }));
    await guildCreate.execute(guildOf({ custom: false }));
    await settle();
    assert.equal(reads, 2, 'asked a second time before giving up');
    assert.equal(noticed(), 0, 'no install notice');
    assert.equal(said(/^warn: \[GuildCreate\] \d+: could not read whether this server is new or a return \(Pool is closed\.\)\. Not known/).length, 1, 'and it is said, not swallowed');
    assert.deepEqual(said(/system\.rejoined|Rejoined/), []);
    assert.equal(wrote(/^INSERT INTO guilds/).length, 1, 'the server is still recorded as present');

    // The first read fails and the second answers: the answer is used.
    asked = []; logged = []; reads = 0;
    global.botManager = manager();
    db(first(noOrientation, (q) => { if (/^SELECT left_at FROM guilds/.test(q)) { if (++reads === 1) throw new Error('read ECONNRESET'); return [{ left_at: null }]; } }));
    await guildCreate.execute(guildOf({ custom: false }));
    await settle();
    assert.deepEqual([reads, noticed(), said(/Not known/).length], [2, 0, 0], 'here all along: nothing to announce, nothing to warn about');
});

test('leave: the mapping stays, in the table and in memory', async () => {
    // A custom bot is only started when it has a row (index.js), and the command pass skips a server the bot is
    // not in: a bot that is removed and invited again comes back by itself. So a leave takes nothing.
    for (const others of [[running(OTHER, [G])], []]) {
        db();
        const manager = { clients: new Map(others), guildBotMapping: new Map([[G, BOT]]) };
        global.botManager = manager;
        const guild = guildOf();
        guild.client.assignedGuilds = [G];
        await guildDelete.execute(guild);
        await settle();
        assert.deepEqual(wrote(/guild_bot_mapping/), [], 'no statement touches the table');
        assert.deepEqual([manager.guildBotMapping.get(G), guild.client.assignedGuilds], [BOT, [G]]);
        assert.equal(wrote(/^INSERT INTO guilds .* left_at/).length, others.length ? 0 : 1, 'the server is marked as left only when none of ours is in it');
    }
    // The bot comes back: the row is its own, nothing is written, and it is on its list.
    const t = mappingTable({ bot_id: BOT });
    const client = { assignedGuilds: [G] };
    assert.equal((await mapOnJoin(G, BOT, OWNER, { db: t.db, manager: null, client })).state, 'mapped');
    assert.deepEqual([t.writes, client.assignedGuilds], [[], [G]]);
});

// ── the guide ──

const refused = (code, message) => Object.assign(new Error(message), { code });
function channelOf(id, name, { send } = {}) {
    const posts = [];
    const channel = {
        id, name, type: ChannelType.GuildText, guildId: G, posts, edits: 0, isTextBased: () => true,
        permissionsFor: () => ({ has: () => true }),
        send: send ?? (async (m) => {
            const msg = { id: `90000000000000000${posts.length + 1}`, author: { id: BOT }, embeds: m.embeds, edit: async () => { channel.edits++; } };
            posts.push(msg);
            return msg;
        }),
        messages: {
            fetch: async (what) => {
                if (channel.unreadable) throw refused(50001, 'Missing Access');
                if (typeof what === 'object') return new Collection(posts.map((m) => [m.id, m]));
                const found = posts.find((m) => m.id === what);
                if (!found) throw refused(10008, 'Unknown Message');
                return found;
            },
            delete: async () => {},
        },
    };
    return channel;
}

/** orientation_config for one server: `row` may carry `age`, the minutes since it was last written. */
function guideTable(row = null, { recordFails = 0 } = {}) {
    const t = { row: row ? { age: 0, ...row } : null, recordFails };
    const staleSql = `message_id IS NULL AND updated_at < NOW() - INTERVAL ${STALE_CLAIM_MINUTES} MINUTE`;
    db((q, p) => {
        if (/^SELECT left_at FROM guilds/.test(q)) return t.prior;
        if (!/orientation_config/.test(q)) return undefined;
        const stale = () => !!t.row && !t.row.message_id && t.row.age > STALE_CLAIM_MINUTES;
        if (q.startsWith(`SELECT channel_id, message_id, (${staleSql}) AS stale FROM orientation_config WHERE guild_id = ?`)) {
            return t.row ? [{ channel_id: t.row.channel_id, message_id: t.row.message_id, stale: stale() ? 1 : 0 }] : [];
        }
        if (/^SELECT (channel_id, message_id|message_id, channel_id) FROM orientation_config WHERE guild_id = \?$/.test(q)) return t.row ? [{ channel_id: t.row.channel_id, message_id: t.row.message_id }] : [];
        if (q === 'INSERT IGNORE INTO orientation_config (guild_id, channel_id, message_id) VALUES (?, ?, NULL)') {
            if (t.row) return { affectedRows: 0 };
            t.row = { channel_id: p[1], message_id: null, age: 0 };
            return { affectedRows: 1 };
        }
        if (q === 'UPDATE orientation_config SET channel_id = ?, message_id = NULL, updated_at = NOW() WHERE guild_id = ? AND message_id = ?') {
            if (t.row?.message_id !== p[2]) return { affectedRows: 0 };
            t.row = { channel_id: p[0], message_id: null, age: 0 };
            return { affectedRows: 1 };
        }
        if (q === `UPDATE orientation_config SET channel_id = ?, updated_at = NOW() WHERE guild_id = ? AND ${staleSql}`) {
            if (!stale()) return { affectedRows: 0 };
            t.row = { channel_id: p[0], message_id: null, age: 0 };
            return { affectedRows: 1 };
        }
        if (q === 'UPDATE orientation_config SET channel_id = ?, message_id = ? WHERE guild_id = ?') { t.row = { channel_id: p[0], message_id: p[1], age: 0 }; return { affectedRows: 1 }; }
        if (/^INSERT INTO orientation_config \(guild_id, channel_id, message_id\) VALUES \(\?, \?, \?\) ON DUPLICATE KEY UPDATE/.test(q)) {
            if (t.recordFails-- > 0) throw new Error('Connection lost: The server closed the connection.');
            t.row = { channel_id: p[1], message_id: p[2], age: 0 };
            return { affectedRows: 1 };
        }
        if (q === 'DELETE FROM orientation_config WHERE guild_id = ? AND message_id IS NULL') {
            if (t.deleteFails) throw new Error('Pool is closed.');
            if (t.row && !t.row.message_id) t.row = null;
            return { affectedRows: 1 };
        }
        throw new Error(`not a statement of the guide: ${q}`);
    });
    return t;
}
const CH = '400000000000000001';

test('the guide: at a start, a server that has one on record never gets a second', async () => {
    const channel = channelOf(CH, 'bot-commands');
    const guild = guildOf({ channels: [channel] });

    // On record, and the message is there: brought up to date where it is.
    await channel.send({ embeds: [] });
    const kept = guideTable({ channel_id: CH, message_id: channel.posts[0].id });
    assert.deepEqual(await orientationOnJoin(guild.client, guild), { action: 'kept' });
    assert.deepEqual([channel.posts.length, channel.edits], [1, 1]);
    assert.equal(kept.row.message_id, channel.posts[0].id);
    assert.deepEqual(wrote(/^(INSERT|DELETE|UPDATE)/), []);

    // On record, and the message is gone (somebody deleted it by hand): at a plain start it is left at that.
    const gone = guideTable({ channel_id: CH, message_id: '900000000000000099' });
    assert.deepEqual(await orientationOnJoin(guild.client, guild), { action: 'kept' });
    assert.equal(channel.posts.length, 1, 'no new guide at every start of every process');
    assert.equal(gone.row.message_id, '900000000000000099');
    assert.deepEqual(wrote(/^(INSERT|DELETE|UPDATE)/), []);
});

test('the guide: a bot that is really added again posts a new one when the old one is gone, and only then', async () => {
    // The recorded message is gone.
    const channel = channelOf(CH, 'bot-commands');
    const guild = guildOf({ channels: [channel] });
    const t = guideTable({ channel_id: CH, message_id: '900000000000000099' });
    assert.deepEqual(await orientationOnJoin(guild.client, guild, { rejoin: true }), { action: 'posted', channel: 'bot-commands' });
    assert.equal(channel.posts.length, 1);
    assert.equal(t.row.message_id, channel.posts[0].id, 'and the record names the new one');

    // The recorded channel is gone: a new one in the channel it would choose today.
    const fresh = channelOf('400000000000000002', 'bot-commands');
    const moved = guildOf({ channels: [fresh] });
    moved.channels.fetch = async () => { throw refused(10003, 'Unknown Channel'); };
    const t2 = guideTable({ channel_id: CH, message_id: '900000000000000099' });
    assert.equal((await orientationOnJoin(moved.client, moved, { rejoin: true })).action, 'posted');
    assert.deepEqual([fresh.posts.length, t2.row.channel_id], [1, fresh.id]);

    // The recorded message is there: kept and brought up to date.
    const there = channelOf(CH, 'bot-commands');
    await there.send({ embeds: [] });
    const g3 = guildOf({ channels: [there] });
    guideTable({ channel_id: CH, message_id: there.posts[0].id });
    assert.deepEqual(await orientationOnJoin(g3.client, g3, { rejoin: true }), { action: 'kept' });
    assert.deepEqual([there.posts.length, there.edits], [1, 1]);

    // It cannot be told (the channel cannot be read right now): not known is not "gone".
    const closed = channelOf(CH, 'bot-commands');
    closed.unreadable = true;
    const g4 = guildOf({ channels: [closed] });
    const t4 = guideTable({ channel_id: CH, message_id: '900000000000000099' });
    assert.deepEqual(await orientationOnJoin(g4.client, g4, { rejoin: true }), { action: 'kept' });
    assert.deepEqual([closed.posts.length, t4.row.message_id], [0, '900000000000000099']);

    // The event says which it is: a server that was here all along is a start, one that had left is a return.
    const ev = channelOf(CH, 'bot-commands');
    const g5 = guildOf({ custom: false, channels: [ev] });
    const t5 = guideTable({ channel_id: CH, message_id: '900000000000000099' });
    t5.prior = [{ left_at: null }];
    await guildCreate.execute(g5);
    assert.equal(ev.posts.length, 0, 'found in place at a start: nothing posted');
    t5.prior = [{ left_at: new Date('2026-01-01T00:00:00Z') }];
    await guildCreate.execute(g5);
    await settle();
    assert.equal(ev.posts.length, 1, 'back after it had left: a new guide');
    assert.equal(t5.row.message_id, ev.posts[0].id);
});

test('the guide: two that start at once post one', async () => {
    const channel = channelOf(CH, 'bot-commands');
    const guild = guildOf({ channels: [channel] });
    const t = guideTable();
    const results = await Promise.all([orientationOnJoin(guild.client, guild), orientationOnJoin(guild.client, guild)]);
    assert.deepEqual(results.map((r) => r.action).sort(), ['kept', 'posted']);
    assert.equal(channel.posts.length, 1);
    assert.equal(t.row.message_id, channel.posts[0].id);
    assert.match(channel.posts[0].embeds[0].data.author.name, / — Server Guide$/, 'the guide itself');

    // No channel to post in: nothing is claimed.
    guideTable();
    assert.deepEqual(await orientationOnJoin(guildOf().client, guildOf()), { action: 'none' });
    assert.deepEqual(wrote(/^(INSERT|UPDATE|DELETE)/), []);
});

test('the guide: a claim that was never finished does not block for good, and heals with one post', async () => {
    // A record with no message, as one row has today. Fresh: somebody is posting right now.
    const channel = channelOf(CH, 'bot-commands');
    const guild = guildOf({ channels: [channel] });
    const busy = guideTable({ channel_id: CH, message_id: null, age: 1 });
    assert.deepEqual(await orientationOnJoin(guild.client, guild), { action: 'kept' });
    assert.deepEqual([channel.posts.length, busy.row.message_id], [0, null]);

    // Older than a few minutes: free. Every process and every bot of ours in the server sees it at the next
    // start; one of them takes it and posts.
    const t = guideTable({ channel_id: CH, message_id: null, age: 60 * 24 * 30 });
    const results = await Promise.all([1, 2, 3, 4].map(() => orientationOnJoin(guild.client, guild)));
    assert.deepEqual(results.map((r) => r.action).sort(), ['kept', 'kept', 'kept', 'posted']);
    assert.equal(channel.posts.length, 1, 'one post, not one for each that started');
    assert.equal(t.row.message_id, channel.posts[0].id);
    // And the start after that has a guide on record.
    assert.deepEqual(await orientationOnJoin(guild.client, guild), { action: 'kept' });
    assert.equal(channel.posts.length, 1);

    // The channel somebody chose on the dashboard is used while the bot can write there, not the one it would pick.
    const chosen = channelOf('400000000000000003', 'welcome-desk');
    const picked = channelOf(CH, 'bot-commands');
    const g2 = guildOf({ channels: [picked, chosen] });
    guideTable({ channel_id: chosen.id, message_id: null, age: 30 });
    assert.deepEqual(await orientationOnJoin(g2.client, g2), { action: 'posted', channel: 'welcome-desk' });
    assert.deepEqual([chosen.posts.length, picked.posts.length], [1, 0]);
    // When that channel is gone, the one it would pick.
    const again = channelOf(CH, 'bot-commands');
    const g3 = guildOf({ channels: [again] });
    guideTable({ channel_id: chosen.id, message_id: null, age: 30 });
    assert.deepEqual(await orientationOnJoin(g3.client, g3), { action: 'posted', channel: 'bot-commands' });
});

test('the guide: a post that went out but could not be recorded is found again, not posted twice', async () => {
    const channel = channelOf(CH, 'bot-commands');
    const guild = guildOf({ channels: [channel] });
    const t = guideTable(null, { recordFails: 1 });
    await assert.rejects(() => orientationOnJoin(guild.client, guild), /Connection lost/);
    assert.equal(channel.posts.length, 1, 'the guide is in the channel');
    assert.equal(t.row, null, 'and nothing is on record');

    // The next start: the channel is searched before anything is sent.
    assert.deepEqual(await orientationOnJoin(guild.client, guild), { action: 'found', channel: 'bot-commands' });
    assert.equal(channel.posts.length, 1, 'no second guide');
    assert.equal(t.row.message_id, channel.posts[0].id, 'it is on record again');
    assert.equal(channel.edits, 1, 'and brought up to date');

    // Somebody else's message, or another embed of ours, is not taken for the guide.
    const other = channelOf(CH, 'bot-commands');
    other.posts.push({ id: '900000000000000050', author: { id: '200000000000000099' }, embeds: channel.posts[0].embeds, edit: async () => {} });
    other.posts.push({ id: '900000000000000051', author: { id: BOT }, embeds: [{ data: { author: { name: 'Test bot — Level up' }, footer: { text: 'Use /help for the full command list' } } }], edit: async () => {} });
    other.posts.push({ id: '900000000000000052', author: { id: BOT }, embeds: [], edit: async () => {} });
    const g2 = guildOf({ channels: [other] });
    guideTable();
    assert.equal((await orientationOnJoin(g2.client, g2)).action, 'posted');
    assert.equal(other.posts.length, 4);

    // A guide another of our bots wrote is ours.
    const shared = channelOf(CH, 'bot-commands');
    shared.posts.push({ id: '900000000000000060', author: { id: OTHER }, embeds: channel.posts[0].embeds, edit: async () => {} });
    const g3 = guildOf({ channels: [shared] });
    global.botManager = { clients: new Map([[OTHER, { user: { id: OTHER } }]]) };
    const t3 = guideTable();
    assert.equal((await orientationOnJoin(g3.client, g3)).action, 'found');
    assert.deepEqual([shared.posts.length, t3.row.message_id], [1, '900000000000000060']);
});

test('the guide: a post that fails gives the claim back, and a claim that cannot be given back frees itself', async () => {
    const channel = channelOf(CH, 'bot-commands', { send: async () => { throw new Error('Missing Access'); } });
    const guild = guildOf({ channels: [channel] });
    const t = guideTable();
    await assert.rejects(() => orientationOnJoin(guild.client, guild), /Missing Access/);
    assert.equal(t.row, null, 'the next start tries again');
    assert.equal(wrote(/^DELETE FROM orientation_config WHERE guild_id = \? AND message_id IS NULL$/).length, 1, 'only an empty claim: never a record of a guide that exists');

    // The claim cannot be removed either (the database went away in between): it stays, with no message.
    const stuck = guideTable();
    stuck.deleteFails = true;
    await assert.rejects(() => orientationOnJoin(guild.client, guild), /Missing Access/);
    assert.deepEqual([stuck.row.message_id, said(/its empty record could not be removed/).length], [null, 1]);
    // Minutes later it is free, and a working channel gets the guide.
    stuck.deleteFails = false;
    stuck.row.age = STALE_CLAIM_MINUTES + 1;
    const working = channelOf(CH, 'bot-commands');
    const g2 = guildOf({ channels: [working] });
    assert.equal((await orientationOnJoin(g2.client, g2)).action, 'posted');
    assert.equal(working.posts.length, 1);

    // The event reports a failed post and goes on.
    const t3 = guideTable();
    t3.prior = [{ left_at: null }];
    await guildCreate.execute(guildOf({ custom: false, channels: [channel] }));
    assert.equal(said(/^error: \[GuildCreate\] Failed to post orientation message/).length, 1);
});
