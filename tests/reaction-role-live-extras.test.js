import test from 'node:test';
import assert from 'node:assert/strict';
import { EmbedBuilder } from 'discord.js';

/*
 * A panel redrawn from its row (dashboard save, role added, Repost) keeps the fields and extra
 * embeds a takeover script put on the live message, since the row cannot store them. DB-free.
 */
const { keepLiveExtras, buildPanelEmbed, ROLE_LIST_FIELD_NAME } = await import('../core/reaction-role-embed.js');

const PANEL = { panel_name: 'Rules', description: 'Be kind.', embed_color: '#112233', interaction_type: 'reaction' };
const LIST = '✅ — <@&900000000000000001>\n';
const built = (panel = PANEL, list = LIST) => [buildPanelEmbed(panel, list)];
const names = (e) => (e.fields || []).map(f => f.name);

test('no extras on the live message: the panel is drawn from the row as before', () => {
    const live = [{ title: 'Rules', description: 'old text', fields: [{ name: ROLE_LIST_FIELD_NAME, value: 'old list' }] }];
    const out = keepLiveExtras(built(), live);
    assert.equal(out.length, 1);
    assert.equal(out[0].description, 'Be kind.');
    assert.deepEqual(names(out[0]), [ROLE_LIST_FIELD_NAME]);
    assert.equal(out[0].fields[0].value, LIST);
});

test('live fields are kept ahead of the role list, and the old role list is not doubled', () => {
    const live = [{ title: 'Rules', fields: [
        { name: '1. Respect', value: 'No insults' },
        { name: ROLE_LIST_FIELD_NAME, value: 'stale list' },
        { name: '2. No spam', value: 'Keep it on topic', inline: true },
    ] }];
    const out = keepLiveExtras(built(), live);
    assert.deepEqual(names(out[0]), ['1. Respect', '2. No spam', ROLE_LIST_FIELD_NAME]);
    assert.equal(out[0].fields[1].inline, true);
    assert.equal(out[0].fields[2].value, LIST);
    assert.equal(out[0].title, 'Rules');
});

test('extra embeds stay after the panel embed, unchanged', () => {
    const second = { title: 'Part 2', description: 'More rules', color: 0x445566 };
    const third = { description: 'Part 3' };
    const out = keepLiveExtras(built(), [{ title: 'Rules' }, second, third]);
    assert.equal(out.length, 3);
    assert.equal(out[0].description, 'Be kind.');
    assert.deepEqual(out[1], second);
    assert.deepEqual(out[2], third);
});

test('a panel without a role list keeps the live fields only', () => {
    const out = keepLiveExtras(built({ ...PANEL, show_role_list: 0 }), [{ fields: [{ name: 'Note', value: 'Read this' }] }]);
    assert.deepEqual(names(out[0]), ['Note']);
});

test('25 live fields: the role list is left out so the live fields survive', () => {
    const fields = Array.from({ length: 25 }, (_, i) => ({ name: `Rule ${i + 1}`, value: 'x' }));
    const out = keepLiveExtras(built(), [{ fields }]);
    assert.equal(out[0].fields.length, 25);
    assert.ok(!names(out[0]).includes(ROLE_LIST_FIELD_NAME));
});

test('extras that would pass 6000 characters: drawn from the row alone', () => {
    const big = { description: 'y'.repeat(4096) };
    const out = keepLiveExtras(built({ ...PANEL, description: 'z'.repeat(3000) }), [{ title: 'Rules' }, big]);
    assert.equal(out.length, 1);
    assert.deepEqual(names(out[0]), [ROLE_LIST_FIELD_NAME]);
});

test('more than 10 embeds in all: drawn from the row alone', () => {
    const live = [{ title: 'Rules' }, ...Array.from({ length: 10 }, (_, i) => ({ description: `part ${i}` }))];
    assert.equal(keepLiveExtras(built(), live).length, 1);
});

test('takes EmbedBuilders and discord.js-style { data } embeds; nothing live returns the built embed', () => {
    const liveBuilder = new EmbedBuilder().setTitle('Rules').addFields({ name: 'Kept', value: 'yes' });
    assert.deepEqual(names(keepLiveExtras(built(), [liveBuilder])[0]), ['Kept', ROLE_LIST_FIELD_NAME]);
    assert.deepEqual(names(keepLiveExtras(built(), [{ data: { fields: [{ name: 'Kept', value: 'yes' }] } }])[0]), ['Kept', ROLE_LIST_FIELD_NAME]);
    for (const live of [undefined, null, []]) {
        const out = keepLiveExtras(built(), live);
        assert.equal(out.length, 1);
        assert.deepEqual(names(out[0]), [ROLE_LIST_FIELD_NAME]);
    }
    assert.deepEqual(keepLiveExtras([], [{ fields: [{ name: 'a', value: 'b' }] }]), []);
});

test('the built embed is not changed in place', () => {
    const b = built();
    keepLiveExtras(b, [{ fields: [{ name: 'Kept', value: 'yes' }] }]);
    assert.deepEqual(names(b[0].toJSON()), [ROLE_LIST_FIELD_NAME]);
});
