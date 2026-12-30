/*
 * A made-up server and database for the tests of core/post-previews: what a feature would post, when, and where a test arrives.
 *
 *   const w = previewWorld({ rows: [[/FROM weather_config/, [row]], [/^SELECT x/, (params) => [...]]] });
 *   await w.show('weather', { form: { ... }, id })      what the page draws        w.line(...)   the line about the next post
 *   await w.test('weather', { ... })                    a test post; w.sent has what went out: [{ to, ...message }]
 *   w.wrote                                             every statement that was not a SELECT: a preview must never have one
 *   w.unknown                                           SELECTs no entry of `rows` answers (they get no rows)
 *
 * `lacks` takes permissions from the bot in #news ('SendMessages'), `cannot` from the person at the page.
 */
import './test-log-dir.js';
import { Collection, PermissionFlagsBits as P } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
process.env.LOG_LEVEL ||= 'error';
const { default: pool } = await import('../../utils/db.js');
const previews = await import('../../core/post-previews/index.js');

export const GUILD = '100000000000000001', NEWS = '100000000000000011', QUIET = '100000000000000012', HIDDEN = '100000000000000013';
export const ROLE = '100000000000000021', ADMIN = '100000000000000031', BOT = '100000000000000099';

const can = (lacks) => ({ has: (flags) => [flags].flat().every((f) => !lacks.some((name) => P[name] === f)) });

export function previewWorld({ rows = [], lacks = [], cannot = [], timezone = 'Europe/Berlin', features } = {}) {
    const sent = [], wrote = [], unknown = [];
    let next = 0;
    const answer = async (sql, params = []) => {
        const text = String(sql).replace(/\s+/g, ' ').trim();
        if (!/^(SELECT|SHOW|WITH)\b/i.test(text)) { wrote.push(text); return [{ affectedRows: 1, insertId: 1 }]; }
        if (/FROM guild_settings/.test(text) && /timezone/.test(text)) return [[{ timezone }]];
        const hit = rows.find(([re]) => re.test(text));
        if (!hit) { unknown.push(text); return [[]]; }
        return [typeof hit[1] === 'function' ? hit[1](params, text) : hit[1]];
    };
    pool.execute = answer;
    pool.query = answer;
    pool.getConnection = async () => ({ execute: answer, query: answer, release() {} });

    const guild = { id: GUILD, name: 'Test server', ownerId: '100000000000000030', memberCount: 120, iconURL: () => null };
    const post = (to) => async (message) => { sent.push({ to, ...message }); return { id: String(++next), url: `https://discord.com/channels/${GUILD}/${to}/${next}` }; };
    const channel = (id, name, extra = {}) => ({
        get client() { return client; },
        id, name, type: 0, guildId: GUILD, guild, isTextBased: () => true, isThread: () => false, toString: () => `<#${id}>`,
        permissionsFor: (who) => can(who?.id === BOT ? (id === NEWS ? lacks : []) : id === QUIET ? ['SendMessages'] : cannot), send: post(id), ...extra,
    });
    const channels = [channel(NEWS, 'news'), channel(QUIET, 'quiet'), channel(HIDDEN, '___hidden___', { flags: 1 << 17 })];
    const user = (id, username) => ({ id, username, displayName: username, displayAvatarURL: () => `https://cdn.example/${username}.png`, send: post(`dm:${id}`) });
    const client = {
        user: { ...user(BOT, 'CertiFried') },
        users: { cache: new Collection(), fetch: async (id) => user(String(id), 'someone') },
        channels: { cache: new Collection(channels.map((c) => [c.id, c])), fetch: async (id) => { throw new Error(`no channel ${id}`); } },
    };
    const me = { ...user(BOT, 'CertiFried'), user: client.user, permissions: can([]), roles: { highest: { position: 50, name: 'CertiFried' } } };
    const admin = { ...user(ADMIN, 'ada'), user: user(ADMIN, 'ada'), permissions: can(['Administrator']), roles: { highest: { position: 5 }, cache: new Collection() } };
    Object.assign(guild, {
        client,
        channels: { cache: new Collection(channels.map((c) => [c.id, c])), fetch: async () => null },
        roles: { cache: new Collection([[ROLE, { id: ROLE, name: 'Fans', hexColor: '#ff8800', mentionable: true, members: new Collection() }]]) },
        members: { me, cache: new Collection([[ADMIN, admin], [BOT, me]]), fetch: async (id) => (id === ADMIN ? admin : null) },
        emojis: { cache: new Collection() },
    });
    client.guilds = { cache: new Collection([[GUILD, guild]]) };
    global.botManager = { getClientForGuild: () => client, allClientValues: () => [client], clients: new Map([['default', client]]) };

    const ask = (run) => (feature, asked = {}) => run(guild, feature, { user: { id: ADMIN }, ...asked }, features);
    return { guild, client, sent, wrote, unknown, rows, show: ask(previews.showPost), line: async (...a) => (await ask(previews.postLine)(...a)).line, test: ask(previews.testPost) };
}

/** The drawn messages as plain text, for looking for words. */
export const words = (shown) => JSON.stringify(shown.messages);
