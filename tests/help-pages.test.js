import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // the handler registry loads modules that need one
const { default: pool } = await import('../utils/db.js');
const { default: help } = await import('../commands/tools/help.js');
const { getButtonHandler, getSelectMenuHandler } = await import('../interactions/handlerRegistry.js');
const { _setDb, _setFeatureReader } = await import('../core/guild-scoped-access.js');

/*
 * /help: the category menu under it is answered, a category longer than one page is shown whole over its pages,
 * and a command only some servers have is listed only where it is available. Fakes only: no Discord, no database.
 */
test.after(() => pool.end());
_setDb({ execute: async () => [[]] });
_setFeatureReader(async () => false);

const OWNER = '100000000000000001';
const OTHER = '100000000000000002';
const command = (name, category, extra = {}) => [name, {
    category, ...extra, data: { name, description: `What ${name} does`, toJSON: () => ({ name, description: `What ${name} does` }) },
}];
const adminNames = Array.from({ length: 45 }, (_, i) => `admin-${String(i + 1).padStart(2, '0')}`);
const commands = new Map([
    ...adminNames.map(n => command(n, 'admin')),
    command('level-x', 'community'),
    command('grow', 'community', { guildScoped: true }),
]);

function interaction(over = {}) {
    const calls = [];
    return {
        calls, guildId: '200000000000000001', user: { id: OWNER },
        client: { commands, user: { username: 'Bot', displayAvatarURL: () => 'https://example.com/a.png' } },
        options: { getString: () => null },
        reply: async (p) => { calls.push(['reply', p]); },
        update: async (p) => { calls.push(['update', p]); },
        ...over,
    };
}
const json = (payload) => ({ embed: payload.embeds[0].toJSON(), rows: (payload.components ?? []).map(r => r.toJSON()) });
const namesIn = (payload) => [...json(payload).embed.description.matchAll(/`\/(admin-\d\d)`/g)].map(m => m[1]);
const buttonsOf = (payload) => json(payload).rows.flatMap(r => r.components).filter(c => c.type === 2);

async function openAdmin() {
    const main = interaction();
    await help.execute(main);
    const menu = json(main.calls[0][1]).rows[0].components[0];
    const press = interaction({ customId: menu.custom_id, values: ['admin'] });
    await getSelectMenuHandler(menu.custom_id)(press);
    return press.calls[0];
}

test('every menu and button of /help has something that answers it', async () => {
    const main = interaction();
    await help.execute(main);
    const menu = json(main.calls[0][1]).rows[0].components[0];
    assert.equal(typeof getSelectMenuHandler(menu.custom_id), 'function');
    assert.equal(typeof getSelectMenuHandler('help_category_select'), 'function', 'menus posted before the update too');
    const [, page] = await openAdmin();
    assert.equal(buttonsOf(page).length, 2);
    for (const b of buttonsOf(page)) assert.equal(typeof getButtonHandler(b.custom_id), 'function', b.custom_id);
});

test('choosing a category shows it in place, and its pages together hold every command', async () => {
    let [kind, page] = await openAdmin();
    assert.equal(kind, 'update');
    const seen = [];
    for (let n = 1; n <= 3; n++) {
        seen.push(...namesIn(page));
        assert.match(json(page).embed.footer.text, new RegExp(`^45 commands in this category · page ${n} of 3$`));
        const next = buttonsOf(page).find(b => b.label === 'Next');
        assert.equal(Boolean(next.disabled), n === 3);
        if (n === 3) break;
        const press = interaction({ customId: next.custom_id });
        await getButtonHandler(next.custom_id)(press);
        [kind, page] = press.calls[0];
        assert.equal(kind, 'update');
    }
    assert.deepEqual(seen, adminNames);
});

test('/help category: the same pages, straight from the command', async () => {
    const i = interaction({ options: { getString: (k) => (k === 'category' ? 'admin' : null) } });
    await help.execute(i);
    assert.equal(i.calls[0][0], 'reply');
    assert.equal(namesIn(i.calls[0][1]).length, 20);
    const small = interaction({ options: { getString: (k) => (k === 'category' ? 'community' : null) } });
    await help.execute(small);
    assert.equal(buttonsOf(small.calls[0][1]).length, 0, 'one page needs no buttons');
    assert.match(json(small.calls[0][1]).embed.footer.text, /^1 command in this category$/);
});

test('someone else pressing gets a private copy of their own; the shared message stays as it is', async () => {
    const [, page] = await openAdmin();
    const next = buttonsOf(page).find(b => b.label === 'Next');
    const press = interaction({ customId: next.custom_id, user: { id: OTHER } });
    await getButtonHandler(next.custom_id)(press);
    assert.equal(press.calls.length, 1);
    const [kind, copy] = press.calls[0];
    assert.equal(kind, 'reply');
    assert.equal(copy.flags, MessageFlags.Ephemeral);
    assert.ok(buttonsOf(copy).every(b => b.custom_id.includes(OTHER)), 'their copy turns its own pages');
    const old = interaction({ customId: 'help_category_select', values: ['admin'] });
    await getSelectMenuHandler('help_category_select')(old);
    assert.equal(old.calls[0][0], 'reply', 'an old menu does not know who ran it, so it answers privately');
});

test('a command only some servers have is not advertised where it is off', async () => {
    const main = interaction();
    await help.execute(main);
    const text = JSON.stringify(json(main.calls[0][1]));
    assert.doesNotMatch(text, /\/grow/);
    assert.match(text, /`46 commands`|46 commands available/);
    _setDb({ execute: async () => [[{ enabled: 1, command_names: null }]] });
    _setFeatureReader(async () => true);
    try {
        const on = interaction();
        await help.execute(on);
        assert.match(JSON.stringify(json(on.calls[0][1])), /\/grow journal/);
    } finally {
        _setDb({ execute: async () => [[]] });
        _setFeatureReader(async () => false);
    }
});
