import test from 'node:test';
import assert from 'node:assert/strict';
import { EmbedBuilder, embedLength } from 'discord.js';

/*
 * Reaction-role panels carry a full custom embed (migration 515): author, title link, footer and a
 * switch for the "Available Roles" field. DB-free: the embed is built by a pure function, and the
 * migration runs against a recording fake.
 */
const embedMod = await import('../core/reaction-role-embed.js');
const rr = await import('../core/reaction-role-manager.js');
const migration = await import('../migrations/515_reaction_panel_embed_fields.js');
const {
    buildPanelEmbed, applyPanelEmbedExtras, panelEmbedExtras, panelEmbedExtrasJSON, cleanPanelEmbedFields,
    nonDefaultEmbedFields, cleanEmbedUrl, showsRoleList, PANEL_EMBED_DEFAULTS, PANEL_EMBED_COLUMNS,
} = embedMod;
const { buildPanelMessage } = rr;
// What Discord receives: discord.js leaves unset keys as `undefined`, which JSON drops.
const wire = (embed) => JSON.parse(JSON.stringify(embed.toJSON()));

// The embed exactly as buildPanelMessage drew it before migration 515 (copied from that revision).
function embedBefore515(panel, rolesText) {
    const embed = new EmbedBuilder()
        .setTitle(panel.panel_name)
        .setColor(panel.embed_color || '#a78bfa');
    if (panel.description) embed.setDescription(panel.description);
    if (panel.thumbnail_url) embed.setThumbnail(panel.thumbnail_url);
    if (panel.image_url) embed.setImage(panel.image_url);
    if (rolesText && !panel.clear_option_label) embed.addFields({ name: 'Available Roles', value: rolesText, inline: false });
    return embed.toJSON();
}

const BASE = {
    panel_name: 'Pick your roles',
    description: 'Grab what you like.',
    embed_color: '#5865f2',
    thumbnail_url: 'https://cdn.example.com/t.png',
    image_url: 'https://cdn.example.com/i.png',
    interaction_type: 'reaction',
};
const MAPPINGS = [
    { role_id: '111111111111111111', emoji_id: '🎮' },
    { role_id: '222222222222222222', emoji_id: '🎨' },
];
const ROLES_TEXT = '🎮 — <@&111111111111111111>\n🎨 — <@&222222222222222222>\n';

// ── Defaults: nothing changes for a panel that never set the new fields ──────

test('a panel without the new fields renders exactly as before (title, text, colour, thumbnail, image, role list)', async () => {
    const { embeds } = await buildPanelMessage({ panel: BASE, mappings: MAPPINGS, guild: null });
    const json = embeds[0].toJSON();
    assert.deepEqual(json, {
        title: 'Pick your roles',
        description: 'Grab what you like.',
        color: 0x5865f2,
        thumbnail: { url: 'https://cdn.example.com/t.png' },
        image: { url: 'https://cdn.example.com/i.png' },
        fields: [{ name: 'Available Roles', value: ROLES_TEXT, inline: false }],
    });
    assert.deepEqual(json, embedBefore515(BASE, ROLES_TEXT));
});

test('a row after migration 515 with every new column at its default renders exactly as before', async () => {
    const fixtures = [
        { ...BASE, ...PANEL_EMBED_DEFAULTS },
        { ...BASE, ...PANEL_EMBED_DEFAULTS, interaction_type: 'button', description: null, thumbnail_url: null, image_url: null },
        { ...BASE, ...PANEL_EMBED_DEFAULTS, interaction_type: 'select_menu', embed_color: null },
        { ...BASE, ...PANEL_EMBED_DEFAULTS, interaction_type: 'select_menu', clear_option_label: 'Remove my role' },
    ];
    for (const panel of fixtures) {
        const { embeds } = await buildPanelMessage({ panel, mappings: MAPPINGS, guild: null });
        const type = panel.interaction_type;
        const rolesText = MAPPINGS.map(m => type === 'reaction' ? `${m.emoji_id} — <@&${m.role_id}>\n` : `▪️ <@&${m.role_id}>\n`).join('');
        assert.deepEqual(embeds[0].toJSON(), embedBefore515(panel, rolesText), JSON.stringify(panel));
    }
    // The default colour is unchanged too.
    assert.equal(buildPanelEmbed({ panel_name: 'X' }).toJSON().color, 0xa78bfa);
});

test('no roles: no field, as before', () => {
    assert.equal(buildPanelEmbed(BASE, '').toJSON().fields, undefined);
});

// ── The new fields ───────────────────────────────────────────────────────────

const FULL = {
    ...BASE,
    author_name: 'Server Staff',
    author_icon_url: 'https://cdn.example.com/a.png',
    title_url: 'https://example.com/rules',
    footer_text: 'React below to get a role',
    footer_icon_url: 'http://cdn.example.com/f.png',
    show_role_list: 1,
};

test('author, title link and footer render, with their icons', () => {
    const json = wire(buildPanelEmbed(FULL, ROLES_TEXT));
    assert.deepEqual(json.author, { name: 'Server Staff', icon_url: 'https://cdn.example.com/a.png' });
    assert.equal(json.url, 'https://example.com/rules');
    assert.deepEqual(json.footer, { text: 'React below to get a role', icon_url: 'http://cdn.example.com/f.png' });
    // Everything that was there before is still there.
    assert.equal(json.title, 'Pick your roles');
    assert.equal(json.description, 'Grab what you like.');
    assert.equal(json.color, 0x5865f2);
    assert.deepEqual(json.thumbnail, { url: 'https://cdn.example.com/t.png' });
    assert.deepEqual(json.image, { url: 'https://cdn.example.com/i.png' });
    assert.deepEqual(json.fields, [{ name: 'Available Roles', value: ROLES_TEXT, inline: false }]);
});

test('the post and refresh path (buildPanelMessage) carries the new fields', async () => {
    const { embeds } = await buildPanelMessage({ panel: { ...FULL, show_role_list: 0 }, mappings: MAPPINGS, guild: null });
    const json = embeds[0].toJSON();
    assert.equal(json.author.name, 'Server Staff');
    assert.equal(json.url, 'https://example.com/rules');
    assert.equal(json.footer.text, 'React below to get a role');
    assert.equal(json.fields, undefined);
});

test('an icon is only used with its text: no author name means no author, no footer text means no footer', () => {
    const json = buildPanelEmbed({ ...BASE, author_icon_url: 'https://a.example/a.png', footer_icon_url: 'https://a.example/f.png' }, ROLES_TEXT).toJSON();
    assert.equal(json.author, undefined);
    assert.equal(json.footer, undefined);
    const nameOnly = wire(buildPanelEmbed({ ...BASE, author_name: '  Staff  ', footer_text: 'Hi' }, ''));
    assert.deepEqual(nameOnly.author, { name: 'Staff' });
    assert.deepEqual(nameOnly.footer, { text: 'Hi' });
    // Whitespace-only text is no text.
    assert.equal(buildPanelEmbed({ ...BASE, author_name: '   ', footer_text: '\n' }).toJSON().author, undefined);
});

// ── show_role_list ───────────────────────────────────────────────────────────

test('show_role_list = 0 leaves out the "Available Roles" field; 1 or absent keeps it', () => {
    for (const off of [0, '0', false]) {
        assert.equal(buildPanelEmbed({ ...BASE, show_role_list: off }, ROLES_TEXT).toJSON().fields, undefined, String(off));
        assert.equal(showsRoleList({ show_role_list: off }), false);
    }
    for (const on of [1, '1', true, undefined, null]) {
        assert.equal(buildPanelEmbed({ ...BASE, show_role_list: on }, ROLES_TEXT).toJSON().fields.length, 1, String(on));
        assert.equal(showsRoleList({ show_role_list: on }), true);
    }
    // A dropdown with a remove option still drops it, whatever the switch says.
    assert.equal(buildPanelEmbed({ ...BASE, show_role_list: 1, clear_option_label: 'Remove' }, ROLES_TEXT).toJSON().fields, undefined);
});

// ── Bad links ────────────────────────────────────────────────────────────────

const BAD_URLS = ['javascript:alert(1)', 'data:image/png;base64,AAAA', 'ftp://example.com/x.png', 'attachment://x.png',
    'not a url', 'example.com/x.png', 'https://exa mple.com/x.png', 'https://example.com/a b.png', 'http://', '',
    '   ', 'https://' + 'a'.repeat(2050) + '.com'];

test('only http(s) links are links', () => {
    for (const bad of BAD_URLS) assert.equal(cleanEmbedUrl(bad), null, bad.slice(0, 40));
    assert.equal(cleanEmbedUrl(null), null);
    assert.equal(cleanEmbedUrl(undefined), null);
    assert.equal(cleanEmbedUrl('  https://example.com/x.png  '), 'https://example.com/x.png');
    // Stored normalised (URL#href).
    assert.equal(cleanEmbedUrl('HTTP://Example.com'), 'http://example.com/');
    assert.equal(cleanEmbedUrl('https://example.com/a?b=ü'), 'https://example.com/a?b=%C3%BC');
});

test('a stored bad link is left out of the embed instead of breaking the message', () => {
    for (const bad of BAD_URLS) {
        let json;
        assert.doesNotThrow(() => {
            json = wire(buildPanelEmbed({ ...BASE, author_name: 'Staff', author_icon_url: bad, title_url: bad,
                footer_text: 'Foot', footer_icon_url: bad }, ROLES_TEXT));
        }, bad.slice(0, 40));
        assert.deepEqual(json.author, { name: 'Staff' });
        assert.equal(json.url, undefined);
        assert.deepEqual(json.footer, { text: 'Foot' });
    }
});

test('saving: bad links are stored as NULL and named in `rejected`; text is trimmed to Discord\'s limits', () => {
    const { values, rejected } = cleanPanelEmbedFields({
        author_name: '  ' + 'A'.repeat(300) + '  ',
        author_icon_url: 'javascript:alert(1)',
        title_url: ' https://example.com/rules ',
        footer_text: 'F'.repeat(2100),
        footer_icon_url: '',
        show_role_list: '0',
        panel_name: 'not mine',
    });
    assert.equal(values.author_name.length, 256);
    assert.equal(values.author_icon_url, null);
    assert.equal(values.title_url, 'https://example.com/rules');
    assert.equal(values.footer_text.length, 2048);
    assert.equal(values.footer_icon_url, null);
    assert.equal(values.show_role_list, 0);
    assert.equal('panel_name' in values, false);
    assert.deepEqual(rejected, ['author_icon_url'], 'an empty link is "not set", not rejected');
});

test('saving: only the keys sent come back (a partial update leaves the rest alone)', () => {
    assert.deepEqual(cleanPanelEmbedFields({ footer_text: 'Hi' }).values, { footer_text: 'Hi' });
    assert.deepEqual(cleanPanelEmbedFields({}).values, {});
    assert.deepEqual(cleanPanelEmbedFields(null).values, {});
    assert.deepEqual(cleanPanelEmbedFields({ author_name: '' }).values, { author_name: null });
});

test('saving: the form\'s hidden 0 + ticked checkbox 1 means on; the hidden 0 alone means off', () => {
    assert.equal(cleanPanelEmbedFields({ show_role_list: ['0', '1'] }).values.show_role_list, 1);
    assert.equal(cleanPanelEmbedFields({ show_role_list: '0' }).values.show_role_list, 0);
    for (const on of [1, '1', true, 'on', 'true']) assert.equal(cleanPanelEmbedFields({ show_role_list: on }).values.show_role_list, 1);
    for (const off of [0, false, 'false', 'off']) assert.equal(cleanPanelEmbedFields({ show_role_list: off }).values.show_role_list, 0);
});

test('truncation never splits an emoji', () => {
    const name = 'A'.repeat(255) + '😀';
    const { values } = cleanPanelEmbedFields({ author_name: name });
    assert.equal(values.author_name, 'A'.repeat(255));
    assert.doesNotThrow(() => buildPanelEmbed({ ...BASE, author_name: name }).toJSON());
});

test('create paths write only non-default values', () => {
    const all = cleanPanelEmbedFields({ author_name: '', author_icon_url: '', title_url: '', footer_text: '', footer_icon_url: '', show_role_list: '1' }).values;
    assert.deepEqual(nonDefaultEmbedFields(all), {});
    assert.deepEqual(nonDefaultEmbedFields({ ...all, footer_text: 'Hi', show_role_list: 0 }), { footer_text: 'Hi', show_role_list: 0 });
    assert.deepEqual(nonDefaultEmbedFields({ panel_name: 'x' }), {});
    assert.deepEqual(PANEL_EMBED_COLUMNS, ['author_name', 'author_icon_url', 'title_url', 'footer_text', 'footer_icon_url', 'show_role_list']);
});

// ── Other renderers and limits ───────────────────────────────────────────────

test('the plain-object form (auto-role categories) uses Discord\'s icon_url names', () => {
    assert.deepEqual(panelEmbedExtrasJSON(FULL), {
        author: { name: 'Server Staff', icon_url: 'https://cdn.example.com/a.png' },
        url: 'https://example.com/rules',
        footer: { text: 'React below to get a role', icon_url: 'http://cdn.example.com/f.png' },
    });
    assert.deepEqual(panelEmbedExtrasJSON(BASE), {});
    assert.deepEqual(panelEmbedExtras(null), {});
});

test('applyPanelEmbedExtras leaves an embed alone when the panel sets nothing (server transfer path)', () => {
    const plain = new EmbedBuilder().setTitle('T').setDescription('D');
    const before = JSON.stringify(plain.toJSON());
    applyPanelEmbedExtras(plain, { panel_name: 'T' });
    assert.equal(JSON.stringify(plain.toJSON()), before);
});

test('a long footer is shortened so the embed stays within Discord\'s 6000 characters', () => {
    const panel = { ...BASE, description: 'D'.repeat(4096), author_name: 'A'.repeat(256), footer_text: 'F'.repeat(2048) };
    const embed = buildPanelEmbed(panel, ROLES_TEXT);
    assert.ok(embedLength(embed.data) <= 6000, String(embedLength(embed.data)));
    const json = embed.toJSON();
    assert.equal(json.description.length, 4096, 'the panel\'s own text is never cut');
    assert.equal(json.author.name.length, 256);
    assert.ok(json.footer.text.length > 0 && json.footer.text.length < 2048);
});

// ── Migration 515 ────────────────────────────────────────────────────────────

function fakeDb({ tableExists = true } = {}) {
    const queries = [];
    return {
        queries,
        async query(sql) {
            queries.push(sql);
            if (/information_schema\.TABLES/.test(sql)) return [tableExists ? [{ 1: 1 }] : []];
            return [{}];
        },
    };
}

test('migration 515 adds the six columns idempotently, and skips a database without the table', async () => {
    const db = fakeDb();
    await migration.up(db);
    const alters = db.queries.filter(q => /^ALTER TABLE reaction_role_panels ADD COLUMN IF NOT EXISTS/.test(q));
    assert.equal(alters.length, 6);
    for (const col of PANEL_EMBED_COLUMNS) assert.ok(alters.some(q => q.includes(`\`${col}\``)), col);
    assert.ok(alters.some(q => /`show_role_list` TINYINT\(1\) NOT NULL DEFAULT 1/.test(q)));
    assert.ok(alters.some(q => /`author_name` VARCHAR\(256\) NULL/.test(q)));
    assert.ok(alters.some(q => /`footer_text` VARCHAR\(2048\) NULL/.test(q)));

    const none = fakeDb({ tableExists: false });
    await migration.up(none);
    assert.equal(none.queries.filter(q => /ALTER/.test(q)).length, 0);

    const downDb = fakeDb();
    await migration.down(downDb);
    assert.equal(downDb.queries.length, 0, 'down() changes nothing');
    assert.equal(migration.default.up, migration.up);
    assert.equal(migration.default.down, migration.down);
});

// ── Review follow-ups (2026-11-28) ───────────────────────────────────────────

const { Embed } = await import('discord.js');
const { default: pool } = await import('../utils/db.js');
const {
    cleanPanelImageFields, availablePanelEmbedColumns, writablePanelEmbedFields, preparePanelSave,
    resetPanelEmbedColumnCache, originalEmbedExtras,
} = embedMod;
const takeover = await import('../core/takeover-manager.js');
const { default: ReactionRoleManager } = rr;

/** A db with mysql2's query(), answering the information_schema lookup with `columns`. */
function columnsDb(columns, { fail = false } = {}) {
    const calls = [];
    return {
        calls,
        async query(sql, params) {
            calls.push({ sql, params });
            if (fail) throw new Error('db down');
            if (/information_schema\.COLUMNS/.test(sql)) return [columns.map(name => ({ name }))];
            return [[]];
        },
    };
}

test('thumbnail and image links are http(s) only too, reported when rejected', () => {
    const { values, rejected } = cleanPanelImageFields({ thumbnail_url: 'javascript:x', image_url: ' https://cdn.example.com/i.png ', panel_name: 'x' });
    assert.deepEqual(values, { thumbnail_url: null, image_url: 'https://cdn.example.com/i.png' });
    assert.deepEqual(rejected, ['thumbnail_url']);
    assert.deepEqual(cleanPanelImageFields({ thumbnail_url: '' }), { values: { thumbnail_url: null }, rejected: [] });
    assert.deepEqual(cleanPanelImageFields({}).values, {});
});

test('the column check asks once and keeps a complete answer', async () => {
    resetPanelEmbedColumnCache();
    const db = columnsDb([...PANEL_EMBED_COLUMNS]);
    const a = await availablePanelEmbedColumns(db);
    const b = await availablePanelEmbedColumns(db, Date.now() + 10 * 60_000);
    assert.equal(db.calls.length, 1);
    assert.deepEqual([...a].sort(), [...PANEL_EMBED_COLUMNS].sort());
    assert.equal(a, b);
    resetPanelEmbedColumnCache();
});

test('before migration 515 the answer is re-asked after a minute, and a failed lookup is not cached (it is retryable)', async () => {
    resetPanelEmbedColumnCache();
    const db = columnsDb([]);
    const t0 = Date.now();
    await availablePanelEmbedColumns(db, t0);
    await availablePanelEmbedColumns(db, t0 + 1000);
    assert.equal(db.calls.length, 1, 'cached within the minute');
    await availablePanelEmbedColumns(db, t0 + 61_000);
    assert.equal(db.calls.length, 2, 'asked again once the migration may have run');

    resetPanelEmbedColumnCache();
    const down = columnsDb([], { fail: true });
    await assert.rejects(availablePanelEmbedColumns(down), (e) => e instanceof embedMod.PanelColumnsUnknownError && e.retryable && e.status === 503);
    await assert.rejects(availablePanelEmbedColumns(down), (e) => embedMod.isPanelColumnsUnknown(e));
    assert.equal(down.calls.length, 2);
    resetPanelEmbedColumnCache();
});

test('without migration 515 the new values are left out and named, never sent to the database', async () => {
    resetPanelEmbedColumnCache();
    const db = columnsDb([]);
    const { write, unavailable } = await writablePanelEmbedFields(db, { footer_text: 'Hi', show_role_list: 0, author_name: null });
    assert.deepEqual(write, {});
    assert.deepEqual(unavailable.sort(), ['footer_text', 'show_role_list'], 'a default value is a no-op, not a loss');

    resetPanelEmbedColumnCache();
    const save = await preparePanelSave(columnsDb([]), {
        thumbnail_url: 'ftp://x', footer_text: 'Hi', show_role_list: ['0'], title_url: 'javascript:1',
    }, { create: true });
    assert.deepEqual(save.embed, {});
    assert.deepEqual(save.images, { thumbnail_url: null });
    assert.deepEqual(save.ignored.sort(), ['footer_text', 'show_role_list', 'thumbnail_url', 'title_url']);
    assert.deepEqual(save.unsupported.sort(), ['footer_text', 'show_role_list']);

    // A plain panel never asks the database at all.
    resetPanelEmbedColumnCache();
    const quiet = columnsDb([]);
    const plain = await preparePanelSave(quiet, { show_role_list: '1', author_name: '' }, { create: true });
    assert.deepEqual(plain, { images: {}, embed: {}, ignored: [], unsupported: [] });
    assert.equal(quiet.calls.length, 0);
    resetPanelEmbedColumnCache();
});

test('with migration 515 an edit writes every key sent, defaults included (so a value can be cleared)', async () => {
    resetPanelEmbedColumnCache();
    const save = await preparePanelSave(columnsDb([...PANEL_EMBED_COLUMNS]), { author_name: '', footer_text: 'Hi', show_role_list: 1 });
    assert.deepEqual(save.embed, { author_name: null, footer_text: 'Hi', show_role_list: 1 });
    assert.deepEqual(save.ignored, []);
    resetPanelEmbedColumnCache();
});

// ── Takeover: the rebuilt panel carries the original's whole embed ───────────

const ORIGINAL = new Embed({
    title: 'Pick your region',
    url: 'https://example.com/regions',
    description: '🇪🇺 Europe\n🦅 North America',
    author: { name: 'Dyno', icon_url: 'https://cdn.example.com/dyno.png' },
    footer: { text: 'React to get a role', icon_url: 'https://cdn.example.com/f.png' },
    color: 0x2ecc71,
});

test('originalEmbedExtras reads author, title link and footer from a discord.js Embed or API JSON', () => {
    const want = {
        author_name: 'Dyno', author_icon_url: 'https://cdn.example.com/dyno.png',
        title_url: 'https://example.com/regions',
        footer_text: 'React to get a role', footer_icon_url: 'https://cdn.example.com/f.png',
    };
    assert.deepEqual(originalEmbedExtras(ORIGINAL), want);
    assert.deepEqual(originalEmbedExtras(ORIGINAL.toJSON()), want);
    assert.deepEqual(originalEmbedExtras(new EmbedBuilder(ORIGINAL.toJSON())), want);
    assert.deepEqual(originalEmbedExtras({ title: 'No extras' }), {});
    assert.deepEqual(originalEmbedExtras(undefined), {});
});

test('takeover: the rebuild maps the original embed onto the panel columns, and drops the role list it already has', () => {
    const panel = {
        name: 'Pick your region', mode: 'multiple', color: 0x2ecc71,
        description: ORIGINAL.description, fields: [],
        embedExtras: originalEmbedExtras(ORIGINAL),
        roles: [['🇪🇺', '1466950885136400708', 'Europe'], ['🦅', '1466950886134644788', 'North America']],
    };
    const data = takeover.rebuiltPanelEmbedData(panel);
    assert.equal(data.title, 'Pick your region');
    assert.ok(data.description.startsWith('🇪🇺 Europe\n🦅 North America\n\n*'), 'the original words come first');
    assert.equal(data.color, 0x2ecc71);
    assert.equal(data.author_name, 'Dyno');
    assert.equal(data.author_icon_url, 'https://cdn.example.com/dyno.png');
    assert.equal(data.title_url, 'https://example.com/regions');
    assert.equal(data.footer_text, 'React to get a role');
    assert.equal(data.footer_icon_url, 'https://cdn.example.com/f.png');
    assert.equal(data.show_role_list, 0, 'the original text already names every role');

    // The mapping is what createReactionPanel stores: every key passes the save cleaner.
    const cleaned = nonDefaultEmbedFields(cleanPanelEmbedFields(data).values);
    assert.deepEqual(Object.keys(cleaned).sort(), [...PANEL_EMBED_COLUMNS].sort());
});

test('takeover: a panel whose original text does not list its roles keeps the role list; no extras, no keys', () => {
    const base = { name: 'Roles', mode: 'unique', roles: [['🎮', '1', 'Gamer'], ['🎨', '2', 'Artist']] };
    const hand = takeover.rebuiltPanelEmbedData(base);   // a hand-verified table: no description, no embed
    assert.equal('show_role_list' in hand, false);
    for (const col of PANEL_EMBED_COLUMNS) assert.equal(col in hand, false, col);
    assert.equal(hand.description, 'Pick one. Picking another swaps it; click the one you have to remove it.');

    const partial = takeover.rebuiltPanelEmbedData({ ...base, description: 'Gamers click below' });
    assert.equal('show_role_list' in partial, false, 'only one of two roles named');
    assert.equal(takeover.originalListsRoles({ ...base, fields: [{ name: 'Roles', value: '<@&1> and <@&2>' }] }), true);
    assert.equal(takeover.originalListsRoles({ ...base, description: '' }), false);
});

// ── createReactionPanel: the row first, nothing half-made ────────────────────

function fakeClient({ sendFails = false } = {}) {
    const sent = [];
    const channel = {
        isTextBased: () => true,
        async send(payload) {
            if (sendFails) throw new Error('Missing Access');
            const msg = { id: '900000000000000515', payload, deleted: false, async react() {}, async delete() { msg.deleted = true; } };
            sent.push(msg);
            return msg;
        },
    };
    const guild = { channels: { cache: { get: () => channel } } };
    return { sent, client: { guilds: { cache: { get: () => guild } } } };
}

async function withPool({ columns = [...PANEL_EMBED_COLUMNS], insertFails = false, updateFails = false } = {}, fn) {
    const calls = [];
    const real = { execute: pool.execute, query: pool.query };
    pool.query = async (sql, params) => {
        calls.push({ via: 'query', sql, params });
        if (/information_schema\.COLUMNS/.test(sql)) return [columns.map(name => ({ name }))];
        return [[]];
    };
    pool.execute = async (sql, params) => {
        calls.push({ via: 'execute', sql, params });
        if (/^\s*INSERT INTO reaction_role_panels/.test(sql)) {
            if (insertFails) throw new Error("Unknown column 'footer_text'");
            return [{ insertId: 515 }];
        }
        if (updateFails && /^UPDATE reaction_role_panels SET message_id/.test(sql)) throw new Error('lost connection');
        return [{ affectedRows: 1 }];
    };
    resetPanelEmbedColumnCache();
    try { return await fn(calls); } finally { pool.execute = real.execute; pool.query = real.query; resetPanelEmbedColumnCache(); }
}

const ROLES = [{ roleId: '111111111111111111', emoji: '🎮', label: 'Gamer' }];
const head = (sql) => sql.trim().split(/\s+/).slice(0, 3).join(' ');

test('createReactionPanel writes the row before it sends, then records the message id, with the embed columns', async () => {
    await withPool({}, async (calls) => {
        const { client, sent } = fakeClient();
        const made = await new ReactionRoleManager(client).createReactionPanel('1', '2', 'Roles', 'normal', 'button', ROLES,
            { title: 'Roles', description: 'Pick', footer_text: 'Hi', author_name: 'Staff', show_role_list: 0 });
        assert.deepEqual(made, { panelId: 515, messageId: '900000000000000515', unsupported: [] });
        const order = calls.filter(c => c.via === 'execute').map(c => head(c.sql));
        assert.deepEqual(order, ['INSERT INTO reaction_role_panels', 'INSERT INTO reaction_role_mappings', 'UPDATE reaction_role_panels SET']);
        const insert = calls.find(c => /INSERT INTO reaction_role_panels/.test(c.sql));
        assert.match(insert.sql, /VALUES \(\?, \?, NULL,/);
        assert.match(insert.sql, /author_name, footer_text, show_role_list\)/);
        assert.deepEqual(insert.params.slice(-3), ['Staff', 'Hi', 0]);
        const json = wire(sent[0].payload.embeds[0]);
        assert.deepEqual(json.author, { name: 'Staff' });
        assert.deepEqual(json.footer, { text: 'Hi' });
    });
});

test('createReactionPanel without migration 515: posts and saves the panel without the new values', async () => {
    await withPool({ columns: [] }, async (calls) => {
        const { client, sent } = fakeClient();
        const made = await new ReactionRoleManager(client).createReactionPanel('1', '2', 'Roles', 'normal', 'button', ROLES,
            { title: 'Roles', footer_text: 'Hi', show_role_list: 0 });
        assert.equal(made.panelId, 515);
        assert.deepEqual(made.unsupported.sort(), ['footer_text', 'show_role_list'], 'the caller is told what was not kept');
        const insert = calls.find(c => /INSERT INTO reaction_role_panels/.test(c.sql));
        assert.doesNotMatch(insert.sql, /footer_text|show_role_list/);
        assert.equal(wire(sent[0].payload.embeds[0]).footer, undefined, 'the message shows only what the row keeps');
    });
});

test('createReactionPanel: a failed send leaves no row; a failed insert sends nothing', async () => {
    await withPool({}, async (calls) => {
        const { client } = fakeClient({ sendFails: true });
        assert.equal(await new ReactionRoleManager(client).createReactionPanel('1', '2', 'Roles', 'normal', 'button', ROLES, { title: 'Roles' }), null);
        const deletes = calls.filter(c => /^DELETE FROM/.test(c.sql.trim())).map(c => c.sql.trim().split(/\s+/)[2]);
        assert.deepEqual(deletes, ['reaction_role_mappings', 'reaction_role_panels']);
    });
    await withPool({ insertFails: true }, async () => {
        const { client, sent } = fakeClient();
        assert.equal(await new ReactionRoleManager(client).createReactionPanel('1', '2', 'Roles', 'normal', 'button', ROLES, { title: 'Roles' }), null);
        assert.equal(sent.length, 0, 'no orphan message');
    });
});

test('createReactionPanel: a message whose id cannot be recorded is deleted again', async () => {
    await withPool({ updateFails: true }, async (calls) => {
        const { client, sent } = fakeClient();
        assert.equal(await new ReactionRoleManager(client).createReactionPanel('1', '2', 'Roles', 'normal', 'button', ROLES, { title: 'Roles' }), null);
        assert.equal(sent[0].deleted, true);
        assert.ok(calls.some(c => /^DELETE FROM reaction_role_panels/.test(c.sql.trim())));
    });
});

test('the auto-role-category re-render path (EmbedBuilder from a plain object) stays within 6000 characters', () => {
    const base = { title: '🎮 Games', description: 'D'.repeat(4000), color: 0x5865f2 };
    const embed = applyPanelEmbedExtras(new EmbedBuilder(base), { author_name: 'A'.repeat(256), footer_text: 'F'.repeat(2048) });
    assert.ok(embedLength(embed.data) <= 6000);
    assert.equal(wire(embed).description.length, 4000);
    assert.deepEqual(wire(applyPanelEmbedExtras(new EmbedBuilder(base), {})), base);
});

// ── Re-review follow-ups (2026-11-28) ────────────────────────────────────────

const { default: logger } = await import('../utils/logger.js');
const { postStoredPanel } = rr;

test('a failed column lookup keeps the earlier full answer instead of dropping edits', async () => {
    resetPanelEmbedColumnCache();
    await availablePanelEmbedColumns(columnsDb([...PANEL_EMBED_COLUMNS]));
    const down = columnsDb([], { fail: true });
    const have = await availablePanelEmbedColumns(down, Date.now() + 10 * 60_000);
    assert.equal(down.calls.length, 0, 'a full answer is kept, so a broken db is never asked');
    assert.equal(have.size, PANEL_EMBED_COLUMNS.length);
    const save = await preparePanelSave(down, { footer_text: 'Hi' });
    assert.deepEqual(save.embed, { footer_text: 'Hi' });
    resetPanelEmbedColumnCache();
});

test('a failed lookup after a partial answer falls back to the last full answer if one exists, else refuses the save', async () => {
    resetPanelEmbedColumnCache();
    const t0 = Date.now();
    // Partial first (migration half-applied), then the db goes away: no full answer to fall back to.
    await availablePanelEmbedColumns(columnsDb(['author_name']), t0);
    const down = columnsDb([], { fail: true });
    await assert.rejects(availablePanelEmbedColumns(down, t0 + 61_000), (e) => embedMod.isPanelColumnsUnknown(e));
    await assert.rejects(preparePanelSave(down, { footer_text: 'Hi' }), (e) => embedMod.isPanelColumnsUnknown(e),
        'the save is refused, not silently stripped of the footer');
    // A body with no embed keys never needs the lookup, so it still saves.
    assert.deepEqual((await preparePanelSave(down, { thumbnail_url: 'https://a.example/t.png' })).images,
        { thumbnail_url: 'https://a.example/t.png' });
    resetPanelEmbedColumnCache();
});

test('takeover: role labels match whole words only ("He" is not in "the")', () => {
    assert.equal(takeover.mentionsWord('Pick the role you like', 'He'), false);
    assert.equal(takeover.mentionsWord('He/Him — for him', 'He'), true);
    assert.equal(takeover.mentionsWord('pronouns: he', 'He'), true);
    assert.equal(takeover.mentionsWord('Europeans welcome', 'Europe'), false);
    assert.equal(takeover.mentionsWord('From Europe!', 'Europe'), true);
    assert.equal(takeover.mentionsWord('Play on Xbox (Series X)', 'Series X'), true);
    assert.equal(takeover.mentionsWord('C++ devs', 'C++'), true, 'regex characters in a label are literal');
    assert.equal(takeover.mentionsWord('anything', ''), false);

    const pronouns = { name: 'Pronouns', roles: [['', '1', 'He'], ['', '2', 'She']] };
    assert.equal(takeover.originalListsRoles({ ...pronouns, description: 'Tell us about the pronouns she uses' }), false,
        '"the" does not name He');
    assert.equal(takeover.originalListsRoles({ ...pronouns, description: 'He or She' }), true);
    assert.equal(takeover.rebuiltPanelEmbedData({ ...pronouns, description: 'Pick the one that fits' }).show_role_list, undefined);
});

// ── Legacy post route: posts the existing row, never a duplicate ─────────────

function fakeBot({ sendFails = false } = {}) {
    const sent = [];
    const channel = {
        id: '200000000000000515',
        isTextBased: () => true,
        async send(payload) {
            if (sendFails) throw new Error('Missing Access');
            const msg = { id: '910000000000000515', channelId: '200000000000000515', payload, async react() {}, async delete() { msg.deleted = true; } };
            sent.push(msg);
            return msg;
        },
    };
    const guild = { channels: { fetch: async () => channel }, roles: { cache: new Map(), fetch: async () => null } };
    return { sent, channel, botClient: { guilds: { cache: { get: () => guild } } } };
}

async function withPanelRows(panelRow, mappings, fn) {
    const calls = [];
    const real = { execute: pool.execute, query: pool.query };
    pool.query = async () => [[]];
    pool.execute = async (sql, params) => {
        calls.push({ sql: sql.trim(), params });
        if (/^SELECT \* FROM reaction_role_panels/.test(sql.trim())) return [panelRow ? [panelRow] : []];
        if (/^SELECT \* FROM reaction_role_mappings/.test(sql.trim())) return [mappings];
        return [{ affectedRows: 1 }];
    };
    try { return await fn(calls); } finally { pool.execute = real.execute; pool.query = real.query; }
}

const STORED = { id: 42, guild_id: '100000000000000515', channel_id: '200000000000000515', message_id: null,
    panel_name: 'Roles', interaction_type: 'button', footer_text: 'Kept', show_role_list: 0 };
const STORED_MAPS = [{ id: 1, panel_id: 42, role_id: '111111111111111111', emoji_id: '🎮', label: 'Gamer' }];

test('legacy post: the stored row is posted and updated in place; no second row is inserted', async () => {
    await withPanelRows(STORED, STORED_MAPS, async (calls) => {
        const { botClient, sent } = fakeBot();
        const r = await postStoredPanel({ guildId: STORED.guild_id, panelId: 42, botClient });
        assert.equal(r.ok, true);
        assert.equal(r.message.id, '910000000000000515');
        assert.equal(r.panel.message_id, '910000000000000515');
        assert.equal(calls.some(c => /^INSERT INTO reaction_role_panels/.test(c.sql)), false, 'no duplicate row');
        const update = calls.find(c => /^UPDATE reaction_role_panels SET message_id/.test(c.sql));
        assert.deepEqual(update.params, ['910000000000000515', 42]);
        // And it is drawn from the row, embed fields included.
        const json = wire(sent[0].payload.embeds[0]);
        assert.deepEqual(json.footer, { text: 'Kept' });
        assert.equal(json.fields, undefined);
    });
});

test('legacy post: refuses an already-posted panel, a missing one and one without roles', async () => {
    const { botClient, sent } = fakeBot();
    await withPanelRows({ ...STORED, message_id: '900000000000000001' }, STORED_MAPS, async () => {
        assert.deepEqual(await postStoredPanel({ guildId: STORED.guild_id, panelId: 42, botClient }),
            { ok: false, status: 409, error: 'Panel already posted to Discord. Use Repost to post it again.' });
    });
    await withPanelRows(null, [], async () => {
        assert.equal((await postStoredPanel({ guildId: STORED.guild_id, panelId: 42, botClient })).status, 404);
    });
    await withPanelRows(STORED, [], async () => {
        assert.equal((await postStoredPanel({ guildId: STORED.guild_id, panelId: 42, botClient })).status, 400);
    });
    assert.equal(sent.length, 0);
});

test('the legacy router no longer calls createReactionPanel to post', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../dashboard/routes/features/reaction-roles.js', import.meta.url), 'utf8');
    assert.equal(/createReactionPanel\(/.test(src), false);
    assert.match(src, /postStoredPanel\(/);
});

// ── What cannot be rolled back is logged with every id ───────────────────────

async function captureErrors(fn) {
    const errors = [];
    const real = logger.error;
    logger.error = (msg, meta) => { errors.push({ msg: String(msg), meta }); };
    try { await fn(); } finally { logger.error = real; }
    return errors;
}

test('createReactionPanel: a failed send is logged as a possible orphan, with guild and channel ids', async () => {
    const errors = await captureErrors(() => withPool({}, async () => {
        const { client } = fakeClient({ sendFails: true });
        await new ReactionRoleManager(client).createReactionPanel('1', '2', 'Roles', 'normal', 'button', ROLES, { title: 'Roles' });
    }));
    const orphan = errors.find(e => /may still have posted/.test(e.msg));
    assert.ok(orphan, JSON.stringify(errors));
    assert.equal(orphan.meta.guildId, '1');
    assert.equal(orphan.meta.channelId, '2');
    assert.equal(orphan.meta.panelId, 515);
});

test('createReactionPanel: a rollback that cannot delete the message logs its id', async () => {
    const errors = await captureErrors(() => withPool({ updateFails: true }, async () => {
        const { client, sent } = fakeClient();
        const real = client.guilds.cache.get().channels.cache.get().send;
        client.guilds.cache.get().channels.cache.get().send = async (p) => {
            const m = await real(p);
            m.delete = async () => { throw new Error('Unknown Message'); };
            return m;
        };
        await new ReactionRoleManager(client).createReactionPanel('1', '2', 'Roles', 'normal', 'button', ROLES, { title: 'Roles' });
        assert.equal(sent.length, 1);
    }));
    const stuck = errors.find(e => /delete it by hand/.test(e.msg));
    assert.ok(stuck, JSON.stringify(errors));
    assert.deepEqual([stuck.meta.guildId, stuck.meta.channelId, stuck.meta.messageId], ['1', '2', '900000000000000515']);
});

test('postPanelMessage: a message whose id cannot be recorded is deleted, or logged with its id', async () => {
    const real = { execute: pool.execute };
    pool.execute = async (sql) => {
        if (/^UPDATE reaction_role_panels SET message_id/.test(sql.trim())) throw new Error('lost connection');
        return [{}];
    };
    try {
        const { botClient, sent } = fakeBot();
        await assert.rejects(rr.postPanelMessage({ panel: STORED, mappings: STORED_MAPS, botClient }), /lost connection/);
        assert.equal(sent[0].deleted, true);

        const stuckBot = fakeBot();
        const ch = stuckBot.channel;
        const send = ch.send.bind(ch);
        ch.send = async (p) => { const m = await send(p); m.delete = async () => { throw new Error('Missing Permissions'); }; return m; };
        const errors = await captureErrors(async () => {
            await assert.rejects(rr.postPanelMessage({ panel: STORED, mappings: STORED_MAPS, botClient: stuckBot.botClient }));
        });
        const stuck = errors.find(e => /delete it by hand/.test(e.msg));
        assert.ok(stuck);
        assert.deepEqual([stuck.meta.guildId, stuck.meta.channelId, stuck.meta.messageId], [STORED.guild_id, '200000000000000515', '910000000000000515']);
    } finally { pool.execute = real.execute; }
});
