import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Boost thanks: one post and an extra role when a member starts to boost, once, whichever process notices first; the role goes when the
 * boost ends, also when that happened while the bot was away. An in-memory table and fake members: no database, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const real = { execute: pool.execute, query: pool.query };
const sticky = { role_ids: null };   // what sticky roles kept of somebody who left
pool.execute = pool.query = async (sql, p = []) => {   // the rest of the bot's queries (bot message records and the like) find nothing
    if (/FROM role_persistence/.test(sql) && sticky.role_ids) return [[{ id: 1, role_ids: JSON.stringify(sticky.role_ids) }]];
    if (/^UPDATE role_persistence/.test(sql)) sticky.role_ids = JSON.parse(p[0]);
    return [[]];
};
const { onMemberUpdate, runBoostPass, boostPost, boostColumns, refuseBoostForm, LATE_MS } = await import('../core/boost-thanks.js');
const { TABLE_MAP } = await import('../core/privacy-map.js');
const { DELETE_PLAN, KEPT_TEXT } = await import('../core/privacy-tables.js');
const { loadManageSection } = await import('../dashboard/services/manage-sections.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');
const { up } = await import('../migrations/660_boost_thanks.js');
test.after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const G = '200000000000000001', CH = '400000000000000001', ROLE = '500000000000000001', OTHER = '500000000000000002';
const now = Date.UTC(2026, 11, 29, 12), HOUR = 3_600_000;
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function world({ settings = { boost_enabled: 1, boost_channel_id: CH, boost_role_id: ROLE }, rows = [], migrated = true } = {}) {
    const table = new Map(rows.map(r => [r.user_id, { guild_id: G, role_id: null, ...r }]));
    const row = settings && { guild_id: G, boost_turn: 0, ...settings };
    const sent = [], queries = [];
    const db = { execute: async (sql, p = []) => {
        const s = sql.replace(/\s+/g, ' ');
        queries.push(s);
        if (!migrated) throw Object.assign(new Error('no such table'), { code: 'ER_NO_SUCH_TABLE' });
        if (/FROM welcome_settings WHERE guild_id/.test(s)) return [row ? [{ ...row }] : []];
        if (/FROM welcome_settings WHERE boost_enabled = 1/.test(s)) return [row?.boost_enabled ? [{ ...row }] : []];
        if (/^UPDATE welcome_settings SET boost_turn/.test(s)) { row.boost_turn++; return [{}]; }
        if (/^INSERT IGNORE INTO guild_boosters/.test(s)) { if (table.has(p[1])) return [{ affectedRows: 0 }]; table.set(p[1], { guild_id: G, user_id: p[1], role_id: null }); return [{ affectedRows: 1 }]; }
        if (/^UPDATE guild_boosters SET role_id/.test(s)) { table.get(p[2]).role_id = p[0]; return [{}]; }
        if (/^DELETE FROM guild_boosters/.test(s)) { table.delete(p[1]); return [{}]; }
        if (/^SELECT role_id FROM guild_boosters/.test(s)) return [table.has(p[1]) ? [table.get(p[1])] : []];
        if (/^SELECT guild_id, user_id, role_id FROM guild_boosters/.test(s)) return [[...table.values()].map(r => ({ ...r }))];
        throw new Error('unexpected SQL: ' + s);
    } };
    const members = new Map();
    const channel = { id: CH, isTextBased: () => true, send: async (m) => { sent.push(m); return { id: '900000000000000001' }; } };
    const guild = {
        id: G, name: 'Test server', memberCount: 50, premiumSubscriptionCount: 7, premiumTier: 1, channels: { cache: new Map([[CH, channel]]) },
        roles: { cache: new Map([ROLE, OTHER].map(r => [r, { id: r, name: 'Role', position: 2, editable: true, permissions: { bitfield: 0n } }])) },
        members: { cache: members, fetch: async ({ user }) => { if (guild.down) throw new Error('timeout'); return new Map(user.filter(id => members.has(id)).map(id => [id, members.get(id)])); } },
    };
    const member = (id, boostedAgo, roles = [], over = {}) => {
        const cache = new Map(roles.map(r => [r, {}]));
        const m = {
            id, guild, partial: false, displayName: `Member ${id.at(-1)}`, premiumSinceTimestamp: boostedAgo === null ? null : now - boostedAgo, toString: () => `<@${id}>`,
            user: { id, username: `member${id.at(-1)}`, tag: `member${id.at(-1)}`, displayAvatarURL: (o) => (o?.extension ? PIXEL : 'https://example.com/a.png') },
            roles: { cache, add: async (r) => { if (guild.noRoles) throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); cache.set(r, {}); }, remove: async (r) => { const code = guild.noRoles ? 50013 : guild.refuse?.[r]; if (code) throw Object.assign(new Error('refused'), { code }); cache.delete(r); } },
            ...over,
        };
        members.set(id, m);
        return m;
    };
    const was = (m, boostedAgo, over = {}) => ({ ...m, premiumSinceTimestamp: boostedAgo === null ? null : now - boostedAgo, ...over });
    const deps = { db, now, botManager: { getClientForGuild: () => ({ guilds: { cache: new Map([[G, guild]]) } }) } };
    return { table, sent, queries, guild, member, was, update: (a, b) => onMemberUpdate(a, b, deps), pass: () => runBoostPass(deps), row };
}
const ANN = '300000000000000001', BEN = '300000000000000002', CAT = '300000000000000003';

test('a new boost: one post that mentions only the member, the role, and nothing a second time', async () => {
    const w = world();
    const ann = w.member(ANN, 1000);
    await w.update(w.was(ann, null), ann);
    assert.equal(w.sent.length, 1);
    assert.deepEqual(w.sent[0].allowedMentions, { parse: [], users: [ANN] });
    assert.equal(w.sent[0].content, `<@${ANN}>`);
    const embed = w.sent[0].embeds[0].toJSON();
    assert.equal(embed.description, `<@${ANN}> boosted the server. Thank you.`);
    assert.equal(embed.footer.text, 'Test server • 7 boosts');
    assert.equal(embed.title, undefined, 'none of the random join greetings');
    assert.ok(ann.roles.cache.has(ROLE));
    await w.update(w.was(ann, null, { partial: true }), ann);   // the same update again, and the hourly pass in another process
    await w.pass();
    assert.equal(w.sent.length, 1);
});

test('every other member update costs one comparison and no query', async () => {
    const w = world();
    const ann = w.member(ANN, 5 * LATE_MS), ben = w.member(BEN, null);
    await w.update(w.was(ann, 5 * LATE_MS), ann);
    await w.update(w.was(ben, null), ben);
    await w.update(w.was(ben, null, { partial: true }), ben);
    await w.update(w.was(ann, null, { partial: true }), ann);   // not in the cache, boosting for days
    assert.deepEqual(w.queries, []);
});

test('the boost ends: the role goes, unless the member had it before', async () => {
    const w = world();
    const ann = w.member(ANN, 1000), ben = w.member(BEN, 1000, [ROLE]);
    await w.update(w.was(ann, null), ann);
    await w.update(w.was(ben, null), ben);
    for (const m of [ann, ben]) { const before = w.was(m, 1000); m.premiumSinceTimestamp = null; await w.update(before, m); }
    assert.equal(ann.roles.cache.has(ROLE), false);
    assert.equal(ben.roles.cache.has(ROLE), true);
    assert.equal(w.table.size, 0);
});

test('what happened while the bot was away: ended, left, and started', async () => {
    const w = world({ rows: [{ user_id: ANN, role_id: ROLE }, { user_id: BEN, role_id: ROLE }] });
    const ann = w.member(ANN, null, [ROLE]);          // stopped boosting; Ben left the server
    const cat = w.member(CAT, 2 * HOUR);              // boosted two hours ago
    const old = w.member('300000000000000004', 40 * LATE_MS);
    await w.pass();
    assert.equal(ann.roles.cache.has(ROLE), false);
    assert.deepEqual([...w.table.keys()].sort(), [CAT, old.id]);
    assert.ok(cat.roles.cache.has(ROLE) && old.roles.cache.has(ROLE));
    assert.equal(w.sent.length, 1, 'only the recent boost is thanked');
    assert.equal(w.sent[0].content, `<@${CAT}>`);
});

test('Discord not answering changes nothing, and a role that could not be taken back is tried again', async () => {
    const w = world({ rows: [{ user_id: ANN, role_id: ROLE }] });
    const ann = w.member(ANN, null, [ROLE]);
    w.guild.down = true;
    await w.pass();
    assert.equal(w.table.size, 1);
    w.guild.down = false; w.guild.noRoles = true;
    await w.pass();
    assert.equal(w.table.size, 1);
    w.guild.noRoles = false;
    await w.pass();
    assert.deepEqual([w.table.size, ann.roles.cache.has(ROLE)], [0, false]);
});

test('another extra role is chosen: boosters get that one, and lose the old one if the bot gave it', async () => {
    const w = world({ settings: { boost_enabled: 1, boost_channel_id: null, boost_role_id: OTHER }, rows: [{ user_id: ANN, role_id: ROLE }, { user_id: BEN, role_id: null }] });
    const ann = w.member(ANN, 9 * LATE_MS, [ROLE]), ben = w.member(BEN, 9 * LATE_MS, [ROLE]);
    await w.pass();
    assert.deepEqual([...ann.roles.cache.keys()], [OTHER]);
    assert.deepEqual([...ben.roles.cache.keys()], [ROLE, OTHER]);
    assert.equal(w.sent.length, 0);
});

test('another extra role while Discord refuses to take the old one: it is not forgotten, and the boost\'s end still takes it back', async () => {
    const w = world({ settings: { boost_enabled: 1, boost_role_id: OTHER }, rows: [{ user_id: ANN, role_id: ROLE }] });
    const ann = w.member(ANN, 9 * LATE_MS, [ROLE]);
    w.guild.refuse = { [ROLE]: 50013 };
    await w.pass();
    assert.equal(w.table.get(ANN).role_id, ROLE, 'still the role to take back');
    assert.deepEqual([...ann.roles.cache.keys()], [ROLE], 'the new one waits, so nobody has both for good');
    w.guild.refuse = null;
    ann.premiumSinceTimestamp = null;
    await w.pass();
    assert.deepEqual([ann.roles.cache.size, w.table.size], [0, 0]);
});

test('an old extra role or a member that no longer exists counts as taken back', async () => {
    for (const code of [10011, 10007]) {
        const w = world({ settings: { boost_enabled: 1, boost_role_id: OTHER }, rows: [{ user_id: ANN, role_id: ROLE }] });
        const ann = w.member(ANN, 9 * LATE_MS, [ROLE]);
        w.guild.refuse = { [ROLE]: code };
        await w.pass();
        assert.equal(w.table.get(ANN).role_id, OTHER);
        assert.ok(ann.roles.cache.has(OTHER));
    }
});

test('a new extra role the bot cannot give yet: boosters keep the one they have', async () => {
    const w = world({ settings: { boost_enabled: 1, boost_role_id: OTHER }, rows: [{ user_id: ANN, role_id: ROLE }] });
    const ann = w.member(ANN, 9 * LATE_MS, [ROLE]);
    w.guild.roles.cache.get(OTHER).editable = false;
    await w.pass();
    assert.deepEqual([[...ann.roles.cache.keys()], w.table.get(ANN).role_id], [[ROLE], ROLE]);
});

test('/privacy delete in the middle of a boost: the note of the role stays, so the role still goes when the boost ends', async () => {
    const w = world({ rows: [{ user_id: ANN, role_id: ROLE }] });
    const ann = w.member(ANN, 9 * LATE_MS, [ROLE]);
    for (const step of DELETE_PLAN) if (step.table === 'guild_boosters') w.table.delete(ANN);   // what /privacy delete does
    await w.pass();
    const before = w.was(ann, 9 * LATE_MS);
    ann.premiumSinceTimestamp = null;
    await w.update(before, ann);
    assert.deepEqual([ann.roles.cache.has(ROLE), w.table.size], [false, 0]);
    assert.equal(TABLE_MAP.guild_boosters.action, 'keep');
    assert.match(KEPT_TEXT[TABLE_MAP.guild_boosters.kept], /extra role of a server that thanks its boosters/, 'and the member is told');
});

test('a booster who left: sticky roles do not hand the extra role back later', async () => {
    const w = world({ rows: [{ user_id: ANN, role_id: ROLE }] });
    sticky.role_ids = [ROLE, OTHER];
    await w.pass();
    assert.deepEqual(sticky.role_ids, [OTHER]);
    assert.equal(w.table.size, 0);
    sticky.role_ids = null;
});

test('who may save the extra role and the channel: only what they could do themselves, and nothing unchecked', async () => {
    const w = world();
    const me = { roles: { highest: { position: 9 } }, permissions: { has: () => true } };
    const staff = { id: BEN, permissions: { has: (p) => p !== 8n }, roles: { highest: { position: 5 } } };   // everything but Administrator
    let writes = true;
    const channels = { cache: new Map([[CH, { id: CH, name: 'boosts', isTextBased: () => true, permissionsFor: (m) => { assert.equal(m, staff); return { has: () => writes }; } }]]) };
    const guild = { ...w.guild, ownerId: CAT, channels, members: { me, fetch: async () => staff } };
    const ask = (body, over = {}) => refuseBoostForm({ body: { boost_form: '1', boost_enabled: 'on', ...body }, saved: null, guild, userId: BEN, ...over });
    const on = { boost_enabled: 1, boost_role_id: ROLE, boost_channel_id: CH }, off = { ...on, boost_enabled: 0 };
    const same = { boost_role_id: ROLE, boost_channel_id: CH };
    assert.equal(await ask(same), null);
    guild.roles.cache.get(ROLE).position = 7;   // above their own rank, below the bot
    assert.match(await ask({ boost_role_id: ROLE }), /cannot be given/);
    assert.equal(await ask(same, { saved: on }), null, 'saving something else keeps it');
    assert.match(await ask(same, { saved: off }), /cannot be given/, 'switching it on again gives the role too');
    assert.equal(await ask({ ...same, boost_enabled: undefined }, { saved: on }), null, 'anybody may switch it off');
    assert.equal(await ask({ boost_channel_id: CH }, { saved: off }), null, 'or take the role out');
    writes = false;
    assert.match(await ask({ boost_channel_id: CH }), /cannot write in #boosts yourself/);
    assert.equal(await ask({ boost_channel_id: CH }, { saved: { boost_enabled: 1, boost_channel_id: CH } }), null, 'the saved channel stays');
    assert.match(await ask(same, { guild: null }), /could not be checked\. Nothing was saved/);
    assert.equal(await ask(same, { guild: null, saved: on }), null);
    assert.equal(await ask({ ...same, boost_form: undefined }, { guild: null }), null, 'a form without this section');
});

test('switched off, or before the migration, nothing is posted, given or recorded', async () => {
    for (const options of [{ settings: { boost_enabled: 0, boost_channel_id: CH, boost_role_id: ROLE } }, { settings: null }, { migrated: false }]) {
        const w = world(options);
        const ann = w.member(ANN, 1000);
        await w.update(w.was(ann, null), ann);
        await w.pass();
        assert.deepEqual([w.sent.length, w.table.size, ann.roles.cache.size], [0, 0, 0]);
    }
    const off = world({ settings: { boost_enabled: 0 }, rows: [{ user_id: ANN, role_id: ROLE }] });
    const ann = off.member(ANN, null, [ROLE]);
    await off.pass();
    assert.equal(ann.roles.cache.has(ROLE), false, 'switched off later: the role still goes when the boost ends');
});

test('own text, plain style, and a banner whose light designs take turns', async () => {
    const w = world();
    const ann = w.member(ANN, 1000);
    const plain = await boostPost(ann, { boost_message: 'Boost number {boosts}, level {level}, from {user.mention} in {server}', boost_message_type: 'text' });
    assert.equal(plain.content, `Boost number 7, level 1, from <@${ANN}> in Test server`);
    assert.equal(plain.embeds, undefined);
    const s = { boost_banner_enabled: 1, boost_card_style: 'light', boost_card_pool: '["ember","seafoam"]', boost_card_rotation: 'shuffle', boost_card_subtitle: '{boosts} boosts' };
    const cards = [];
    for (const turn of [0, 1, 2]) cards.push((await boostPost(ann, s, { turn })).files[0]);
    assert.match(cards[0].description, /^Thank you, Member 1 — 7 boosts\. Boost thank-you card for/);
    const bytes = cards.map(c => c.attachment.toString('base64'));
    assert.notEqual(bytes[0], bytes[1]);
    assert.equal(bytes[0], bytes[2]);
});

test('the page: what it saves, a control and a label for everything, and an older open page changes nothing', async () => {
    const help = { channelOf: (x) => x || null, textOf: (x) => x || null, styleOf: (x) => (x === 'embed' ? 'embed' : 'text'), colourOf: (x) => x || null, background: null };
    assert.deepEqual(boostColumns({ channel_id: CH }, help), []);
    const saved = Object.fromEntries(boostColumns({ boost_form: '1', boost_enabled: 'on', boost_channel_id: CH, boost_message_type: 'embed', boost_card_style: 'light', boost_card_designs: ['ember', 'seafoam'], boost_role_id: ROLE }, help));
    assert.deepEqual([saved.boost_enabled, saved.boost_channel_id, saved.boost_card_style, saved.boost_card_pool, saved.boost_role_id], [1, CH, 'light', '["ember","seafoam"]', ROLE]);
    assert.equal(Object.fromEntries(boostColumns({ boost_form: '1' }, help)).boost_enabled, 0);

    const views = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/views');
    const guild = { id: G, name: 'Test server', memberCount: 50, members: { me: { roles: { highest: { position: 9 } } } } };
    const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/welcome.ejs'), {
        guild, channels: [{ id: CH, name: 'general', type: 0 }], roles: [{ id: ROLE, name: 'Booster extra', position: 2 }], settings: saved, ...(await loadManageSection('welcome', G, guild)),
    }).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
    assert.doesNotMatch(html, /undefined|\[object/);
    const section = /id="wl-boost-title"[\s\S]*?<\/details>/.exec(html)[0];
    for (const [tag] of section.matchAll(/<(?:input|select|textarea)\b[^>]*>/g)) {
        if (/type="hidden"/.test(tag)) continue;
        const id = /\sid="([^"]+)"/.exec(tag)?.[1];
        const labelled = id ? html.includes(`for="${id}"`) : /type="(?:radio|checkbox)"/.test(tag);   // those sit inside their label
        assert.ok(labelled, tag);
    }
    assert.match(section, new RegExp(`<option value="${ROLE}"[^>]* selected`));
    assert.match(section, /name="boost_card_designs" value="ember" checked/);
    const server = fs.readFileSync(path.join(views, '../server.js'), 'utf8');
    const route = server.slice(server.indexOf("app.post('/manage/:guildId/update-welcome'"), server.indexOf('// Create Poll'));
    assert.match(route, /const vGuild = req\.guildObject \|\| null;/, 'the server checkGuildAdmin found');
    const check = /const refused = await refuseBoostForm\(\{ body: req\.body, saved: prevWelcome, guild: vGuild, userId: req\.user\.id \}\);\s*if \(refused\) return res\.redirect/.exec(route);
    assert.ok(check && check.index < route.indexOf('INSERT INTO welcome_settings'), 'checked before anything is saved');
    assert.match(route, /\.\.\.boostColumns\(req\.body, \{/);
});

test('migration 660 adds the columns and the table once', async () => {
    const have = ['guild_id']; let tables = 0;
    const db = { query: async (sql) => {
        if (/^SHOW COLUMNS/.test(sql)) return [have.map(Field => ({ Field }))];
        if (/CREATE TABLE IF NOT EXISTS guild_boosters/.test(sql)) { tables++; return [{}]; }
        for (const m of sql.matchAll(/ADD COLUMN (\w+)/g)) { assert.ok(!have.includes(m[1])); have.push(m[1]); }
        return [{}];
    } };
    await up(db); await up(db);
    assert.equal(tables, 2);
    for (const name of ['boost_enabled', 'boost_channel_id', 'boost_role_id', 'boost_card_pool', 'boost_turn']) assert.ok(have.includes(name), name);
});
