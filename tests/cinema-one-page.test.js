// One page, one switch for /movie and /watch: Cinema. Until 2026-12-29 a second page (Watch party) had its own switch, host role
// and default voice channel for the same command, and with Cinema off the command did not say where to switch it on.
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import { up } from '../migrations/585_cinema_host_role.js';
import { setConfig, _setDb } from '../core/feature-config.js';
import { resolveWatchPartyStart } from '../handlers/cinema/state.js';
import { loadWatchConfig, memberRights } from '../core/activities/watch/guild-config.js';
import movie from '../commands/media/movie.js';

const G = '100000000000000001', G2 = '100000000000000002', G3 = '100000000000000003';
const HOSTS = '100000000000000031', MODS = '100000000000000032', V = '100000000000000021', V2 = '100000000000000022';
after(async () => { _setDb(null); await pool.end().catch(() => {}); });

/** cinema_config and guild_feature_config as Maps: the statements of migration 585 and of setConfig. */
function fakeDb({ column = true, cinema = {}, old = {} } = {}) {
    const db = { column, cinema: new Map(Object.entries(cinema)), old: new Map(Object.entries(old)), sql: [] };
    db.query = db.execute = async (sql, p = []) => {
        db.sql.push(sql);
        if (/information_schema/.test(sql)) return [db.column ? [{ 1: 1 }] : []];
        if (/^ALTER TABLE cinema_config ADD COLUMN host_role_id/.test(sql)) { db.column = true; return [{}]; }
        if (/^SELECT guild_id, config FROM guild_feature_config/.test(sql)) return [[...db.old].map(([guild_id, config]) => ({ guild_id, config }))];
        if (/^UPDATE cinema_config SET enabled = 0/.test(sql)) { db.cinema.get(p[0]).enabled = 0; return [{}]; }
        if (/^UPDATE guild_feature_config SET config = JSON_SET/.test(sql)) { db.old.set(p[0], { ...db.old.get(p[0]), moved_to_cinema: 1 }); return [{}]; }
        if (/^INSERT INTO cinema_config \(guild_id, enabled, host_role_id/.test(sql)) {
            const had = db.cinema.get(p[0]);
            db.cinema.set(p[0], had ? { ...had, host_role_id: had.host_role_id ?? p[1], default_vc_id: had.default_vc_id ?? p[2] } : { enabled: 0, host_role_id: p[1], default_vc_id: p[2] });
            return [{}];
        }
        if (/^SELECT \* FROM/.test(sql)) return [db.cinema.has(p[0]) ? [{ guild_id: p[0], ...db.cinema.get(p[0]) }] : []];
        if (/^INSERT INTO `cinema_config`/.test(sql)) {
            const cols = [...sql.slice(0, sql.indexOf('VALUES')).matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).slice(2);
            if (!db.column && cols.includes('host_role_id')) throw Object.assign(new Error("Unknown column 'host_role_id' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR' });
            db.cinema.set(p[0], { ...db.cinema.get(p[0]), ...Object.fromEntries(cols.map((c, i) => [c, p[i + 1]])) });
            return [{}];
        }
        throw new Error(`unexpected statement: ${sql}`);
    };
    return db;
}

test('migration 585 moves what the Watch party page held, once', async () => {
    const db = fakeDb({
        column: false,
        cinema: { [G]: { enabled: 1, host_role_id: null, default_vc_id: V }, [G2]: { enabled: 1, host_role_id: null, default_vc_id: null } },
        old: { [G]: { enabled: true, host_role_id: HOSTS, voice_channel_id: V2 }, [G2]: { enabled: false, voice_channel_id: V2 }, [G3]: { host_role_id: HOSTS } },
    });
    await up(db);
    assert.deepEqual(db.cinema.get(G), { enabled: 1, host_role_id: HOSTS, default_vc_id: V }, 'the Cinema page\'s own channel stays');
    assert.deepEqual(db.cinema.get(G2), { enabled: 0, host_role_id: null, default_vc_id: V2 }, 'off on either page was off');
    assert.deepEqual(db.cinema.get(G3), { enabled: 0, host_role_id: HOSTS, default_vc_id: null }, 'never switched on by the move');
    // Switched on and changed on the Cinema page afterwards: a second run keeps that.
    db.cinema.set(G2, { enabled: 1, host_role_id: MODS, default_vc_id: null });
    await up(db);
    assert.deepEqual(db.cinema.get(G2), { enabled: 1, host_role_id: MODS, default_vc_id: null });
    assert.equal(db.sql.filter((s) => s.startsWith('ALTER')).length, 1);
});

test('the Cinema page can be saved before the migration has run; a host role is never dropped silently', async () => {
    const db = fakeDb({ column: false });
    _setDb(db);
    const page = { enabled: 1, host_role_id: null, control_role_id: MODS, default_vc_id: V, jellyfin_library_id: null };
    const saved = await setConfig('cinema', G, page);
    assert.deepEqual([saved.enabled, saved.control_role_id, saved.default_vc_id], [1, MODS, V]);
    await assert.rejects(setConfig('cinema', G, { ...page, host_role_id: HOSTS }), /Unknown column/);
    db.column = true;
    assert.equal((await setConfig('cinema', G, { ...page, host_role_id: HOSTS })).host_role_id, HOSTS);
});

const member = ({ roles = [], manage = false, voice = null } = {}) => ({
    roles: { cache: new Map(roles.map((r) => [r, {}])) }, voice: { channel: voice },
    permissions: { has: (p) => manage && p === PermissionFlagsBits.ManageGuild },
});

test('the host role of the Cinema page decides who may start a film; the default channel is where to go', async () => {
    const voice = { id: V, type: ChannelType.GuildVoice };
    const guild = { id: G, roles: { cache: new Map([[HOSTS, {}]]) }, channels: { cache: new Map([[V2, { id: V2, type: ChannelType.GuildVoice }]]) } };
    const cfg = { enabled: 1, host_role_id: HOSTS, default_vc_id: V2 };
    const start = (m, g = guild, c = cfg) => resolveWatchPartyStart(m, g, c);
    assert.deepEqual(start(member({ voice })), { ok: false, error: `Only members with the <@&${HOSTS}> role can start a film here.` });
    assert.equal(start(member({ voice, roles: [HOSTS] })).ok, true);
    assert.equal(start(member({ voice, manage: true })).ok, true);
    assert.equal(start(member({ voice }), guild, { ...cfg, host_role_id: null }).ok, true);
    assert.equal(start(member({ voice }), { ...guild, roles: { cache: new Map() } }).ok, true, 'a role deleted on Discord locks nobody out');
    // Watch Together can only open where the member is (it used to say yes here, and the next step said no).
    assert.match(start(member({ manage: true })).error, new RegExp(`^Join <#${V2}> first`));
    assert.match(start(member({ manage: true }), guild, { ...cfg, default_vc_id: null }).error, /^Join a voice channel first/);

    const config = await loadWatchConfig(fakeDb({ cinema: { [G]: cfg } }), G);
    assert.deepEqual(memberRights(member({}), { config }), { start: false, control: false }, 'the Activity asks the same setting');
    assert.deepEqual(memberRights(member({ roles: [HOSTS] }), { config }), { start: true, control: false });
});

test('with Cinema off, the command says where to switch it on', async () => {
    const real = pool.execute;
    pool.execute = async () => [[]];
    try {
        const said = [];
        await movie.execute({
            guildId: G, member: member(), user: { id: '100000000000000011' }, reply: async (p) => { said.push(p); },
            options: { getSubcommandGroup: () => null, getSubcommand: () => 'play', getString: () => 'x' },
        });
        assert.match(said[0].content, /\*\*Voice and music\*\*, then \*\*Cinema\*\*/);
        assert.match(said[0].content, /`\/watch config enabled:True`/);
        assert.equal(said[0].ephemeral, true);
    } finally { pool.execute = real; }
});
