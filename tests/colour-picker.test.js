// The colour picker gives the colours of its palette and nothing else, whatever role a press or a form names.
import './fixtures/test-log-dir.js';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { getButtonHandler, getSelectMenuHandler, getModalHandler } = await import('../interactions/handlerRegistry.js');

const G = '100000000000000001', PINK = '500000000000000001', BLUE = '500000000000000002', MODERATOR = '500000000000000003';
const execute = pool.execute;
let palette, allowCustom, created;
beforeEach(() => {
    palette = [PINK, BLUE]; allowCustom = 1; created = [];
    pool.execute = async (sql, p = []) => {
        if (/^SELECT role_id FROM colour_picker_roles/.test(sql)) return [palette.map((role_id) => ({ role_id }))];
        if (/^SELECT allow_custom FROM colour_picker_config/.test(sql)) return [allowCustom === null ? [] : [{ allow_custom: allowCustom }]];
        if (/INTO colour_picker_roles/.test(sql)) palette.push(p[1]);
        return [[]];
    };
});
after(async () => { pool.execute = execute; await pool.end().catch(() => {}); });

/** One press by somebody who wears `wears`. */
async function press(getHandler, customId, { values, fields = {}, wears = [] } = {}) {
    const role = (id, name, color, position) => ({ id, name, color, position, setPosition: async () => {} });
    const roles = new Map([[PINK, role(PINK, 'Pink', 0xF8026D, 3)], [BLUE, role(BLUE, 'Blue', 0x4A6BD6, 2)], [MODERATOR, role(MODERATOR, 'Moderator', 0, 9)]]);
    const guild = { id: G, roles: { cache: roles, create: async (data) => { created.push(data.name); const made = role('500000000000000009', data.name, data.color, 1); roles.set(made.id, made); return made; } } };
    const has = new Map(wears.map((id) => [id, roles.get(id)]));
    const said = [], forms = [];
    await getHandler(customId)({
        customId, values, guild, guildId: G, user: { id: '300000000000000001' },
        member: { id: '300000000000000001', guild, roles: { cache: has, add: async (r) => has.set(r.id, r), remove: async (r) => has.delete(r.id) } },
        fields: { getTextInputValue: (key) => fields[key] ?? '' },
        reply: async (m) => said.push(m.content), showModal: async (m) => forms.push(m),
    });
    return { wears: [...has.keys()], said: said.join(' '), forms: forms.length };
}

test('a colour of the palette replaces the one worn before', async () => {
    assert.deepEqual((await press(getSelectMenuHandler, 'colour_pick:blues', { values: [BLUE], wears: [PINK] })).wears, [BLUE]);
    assert.deepEqual((await press(getSelectMenuHandler, 'colour_pick:blues', { values: [], wears: [BLUE] })).wears, []);
});

test('any other role of the server is not given, and the colour worn stays', async () => {
    const out = await press(getSelectMenuHandler, 'colour_pick:pinks', { values: [MODERATOR], wears: [PINK] });
    assert.deepEqual(out.wears, [PINK]);
    assert.match(out.said, /isn't available/);
});

test('a colour of their own: only where the picker allows it, also when the form comes in', async () => {
    const form = () => press(getModalHandler, 'colour_custom_modal', { fields: { hex: '#123456', name: 'Mine' } });
    assert.deepEqual((await form()).wears, ['500000000000000009']);
    assert.deepEqual(created, ['Mine']);
    for (const setting of [0, null]) {              // switched off; a server without a picker
        created = []; allowCustom = setting;
        assert.equal((await press(getButtonHandler, 'colour_other')).forms, 0);
        const out = await form();
        assert.deepEqual([created, out.wears], [[], []]);
        assert.match(out.said, /switched off/);
    }
});
