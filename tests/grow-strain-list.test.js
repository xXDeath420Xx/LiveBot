import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * /grow strain search, info, random and top read a list with no entries, while the chat bot's !strain has thousands. The
 * commands read both: strains added in this server, and the big list. No database: two small lists stand in.
 */
const pool = (await import('../utils/db.js')).default;
const grow = await import('../commands/community/grow-handlers.js');
const real = pool.execute;
test.after(() => { pool.execute = real; });

const HERE = '100000000000000001', THERE = '100000000000000002';
const added = (over) => ({ id: 1, guild_id: HERE, name: 'Our Own', breeder: 'A member', type: 'indica_dominant', flower_days: 60, difficulty: 2, effects: null, flavors: null, thc_range: null, notes: null, created_at: new Date(0), ...over });
const listed = (over) => ({ name: 'Blue Dream', slug: 'blue-dream', strain_type: 'hybrid', thc_min: '17.0', thc_max: '24.0', effects: '["euphoric","creative","relaxed","happy"]', flavors: null, description: 'From California.', parent_1: null, parent_2: null, ...over });
let own, list;
test.beforeEach(() => { own = [added(), added({ id: 2, guild_id: THERE, name: 'Theirs' })]; list = [listed(), listed({ name: 'Blue Unknown', slug: 'blue-unknown', thc_min: '12.0', thc_max: '20.0', effects: null, description: null })]; });
const like = (text, pattern) => new RegExp(`^${pattern.replace(/%/g, '.*')}$`, 'i').test(text);
pool.execute = async (sql, p = []) => {
    if (/FROM strain_database/.test(sql)) {
        let rows = own.filter((s) => s.guild_id === p[0]);
        if (/ id = \?/.test(sql)) rows = rows.filter((s) => String(s.id) === String(p[1]));
        else if (/ name = \?/.test(sql)) rows = rows.filter((s) => s.name.toLowerCase() === p[1].toLowerCase());
        else if (/LIKE/.test(sql)) rows = rows.filter((s) => like(s.name, p[1]) || like(s.breeder, p[2]));
        return [rows];
    }
    if (/LOWER\(name\) = LOWER\(\?\) LIMIT/.test(sql)) return [list.filter((s) => s.name.toLowerCase() === p[0].toLowerCase())];
    if (/slug = \?/.test(sql)) return [list.filter((s) => s.slug === p[0])];
    if (/LIKE/.test(sql)) return [list.filter((s) => like(s.name, p[0]) || (p.length > 2 && like(s.name, p[1])))];
    if (/ORDER BY RAND/.test(sql)) return [list.filter((s) => s.effects).slice(0, 1)];
    return [[]];
};

async function run(handler, options = {}) {
    let reply;
    await handler({ guildId: HERE, guild: { id: HERE }, options: { getString: (k) => options[k] ?? null }, deferReply: async () => {}, editReply: async (r) => { reply = r; } });
    if (reply.embeds) return reply.embeds[0].toJSON();
    // An answer that repeats what somebody typed pings nobody.
    if (reply.content) assert.deepEqual(reply.allowedMentions, { parse: [] });
    return reply.content ?? reply;
}
const text = (card) => JSON.stringify(card);

test('search finds strains of the big list and those of this server only', async () => {
    const card = await run(grow.handleStrainSearch, { query: 'blue' });
    assert.deepEqual(card.fields, [{ name: 'Strain list', value: '**Blue Dream** · Hybrid · euphoric, creative, relaxed\n**Blue Unknown**' }]);
    assert.match(text(await run(grow.handleStrainSearch, { query: 'our' })), /Added in this server.*#1.*Our Own.*Indica Dominant · 60 days/);
    assert.match(await run(grow.handleStrainSearch, { query: 'theirs' }), /No strains found/);
});

test('info takes a name or the number of a strain added here', async () => {
    const card = await run(grow.handleStrainInfo, { strain: 'blue dream' });
    assert.equal(card.title, 'Blue Dream');
    assert.deepEqual(card.fields.map((f) => [f.name, f.value]), [['Type', 'Hybrid'], ['THC', '17% to 24%'], ['Effects', 'euphoric, creative, relaxed, happy']]);
    for (const strain of ['1', '#1', 'our own']) assert.equal((await run(grow.handleStrainInfo, { strain })).title, 'Our Own', strain);
    assert.match(await run(grow.handleStrainInfo, { strain: '2' }), /No strain found/, 'not the strain of another server');
});

test('the short command !straininfo asks for the same thing', async () => {
    const { getCommand } = await import('../core/prefix-command-registry.js');
    const [arg] = getCommand('straininfo').args;
    assert.deepEqual([arg.name, arg.type, arg.rest], ['strain', 'string', true]);
    const { default: command } = await import('../commands/community/grow.js');
    const info = command.data.toJSON().options.find((g) => g.name === 'strain').options.find((s) => s.name === 'info');
    assert.deepEqual(info.options.map((o) => [o.name, o.type]), [['strain', 3]]);
});

test('a row that is only a name does not show the values every such row has', async () => {
    const card = await run(grow.handleStrainInfo, { strain: 'Blue Unknown' });
    assert.equal(card.description, 'Only the name of this strain is known.');
    assert.equal(card.fields, undefined);
});

test('random always has something, and "top" says what it is a list of', async () => {
    own = [];
    assert.equal((await run(grow.handleStrainRandom)).title, 'Random Strain: Blue Dream');
    assert.match(await run(grow.handleStrainTop), /Nobody has added a strain in this server yet/);
    own = [added()]; list = [];
    assert.equal((await run(grow.handleStrainRandom)).title, 'Random Strain: Our Own');
});
