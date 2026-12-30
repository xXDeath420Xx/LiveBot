import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import {
    LFG_PANEL_ACTIVITIES, lfgPanelId, parseLfgPanelId, buildLfgPanel, lfgPlayers, rosterText,
    handleButton, handlePanelButton, handlePanelModal,
} from '../commands/games/arcade-lfg-handler.js';
import { getButtonHandler, getModalHandler } from '../interactions/handlerRegistry.js';

/*
 * LFG sign-up panel (2026-12-11, a server's World of Warcraft section) and the LFG button routing fix: a panel
 * of Raid / Dungeon / Questing buttons opens a form that posts the usual LFG card, pinging the button's role; the
 * card lists who is in. Pure parts and the registry only: nothing reaches Discord or the database.
 */
test.after(() => pool.end());

const ROLE = '1581200000000000001';

test('panel ids carry the activity, the role and the game (which may hold a colon), and read back', () => {
    const id = lfgPanelId('lfgp', 'raid', ROLE, 'World of Warcraft: Midnight');
    assert.equal(id, `lfgp:raid:${ROLE}:World of Warcraft: Midnight`);
    assert.ok(id.length <= 100);
    assert.deepEqual(parseLfgPanelId(id), { prefix: 'lfgp', activity: 'raid', roleId: ROLE, game: 'World of Warcraft: Midnight' });
    assert.deepEqual(parseLfgPanelId(lfgPanelId('lfgpm', 'quest', 'not-a-role', 'WoW')), { prefix: 'lfgpm', activity: 'quest', roleId: null, game: 'WoW' });
    const long = lfgPanelId('lfgpm', 'dungeon', ROLE, 'x'.repeat(200));
    assert.ok(long.length <= 100, 'a form id stays inside Discord\'s 100');
    assert.equal(parseLfgPanelId(long).game.length, 60);
    for (const bad of ['lfgp:heist::WoW', 'lfgp:raid::', 'lfg_join', '', null]) assert.equal(parseLfgPanelId(bad), null, String(bad));
});

test('the panel message: one button per activity in order, each opening that activity with its role', () => {
    const msg = buildLfgPanel({ game: 'World of Warcraft', buttons: [{ activity: 'raid', roleId: ROLE }, { activity: 'dungeon' }, { activity: 'quest' }, { activity: 'nope' }] });
    assert.equal(msg.embeds[0].title, 'World of Warcraft sign-ups');
    const buttons = msg.components[0].components;
    assert.deepEqual(buttons.map((b) => b.label), ['Start a raid group', 'Start a dungeon group', 'Start a questing group']);
    assert.deepEqual(buttons.map((b) => parseLfgPanelId(b.custom_id).activity), ['raid', 'dungeon', 'quest']);
    assert.equal(parseLfgPanelId(buttons[0].custom_id).roleId, ROLE);
    assert.equal(parseLfgPanelId(buttons[1].custom_id).roleId, null);
    assert.throws(() => buildLfgPanel({ game: '', buttons: [{ activity: 'raid' }] }));
    assert.throws(() => buildLfgPanel({ game: 'WoW', buttons: [] }));
    for (const a of Object.values(LFG_PANEL_ACTIVITIES)) assert.ok(a.players >= 2 && a.players <= 25);
});

test('players from the form: a whole number 2-25 only; the roster lists each member once, host first', () => {
    assert.equal(lfgPlayers(' 20 '), 20);
    assert.equal(lfgPlayers('2'), 2);
    for (const bad of ['1', '26', '5.5', 'five', '', '-3', '100']) assert.equal(lfgPlayers(bad), null, bad);
    assert.equal(rosterText(['1', '2', '1']), '<@1>, <@2>');
    assert.equal(rosterText([]), 'Nobody yet');
    assert.equal(rosterText(Array.from({ length: 30 }, (_, i) => String(100000000000000000n + BigInt(i)))).split(', ').length, 25);
});

test('the registry answers LFG Join / Leave / Close, the panel buttons and the panel form (the old "lfg" command lookup found nothing)', () => {
    for (const id of ['lfg_join', 'lfg_leave', 'lfg_close']) assert.equal(getButtonHandler(id), handleButton, id);
    assert.equal(getButtonHandler(lfgPanelId('lfgp', 'raid', ROLE, 'WoW')), handlePanelButton);
    assert.equal(getModalHandler(lfgPanelId('lfgpm', 'raid', ROLE, 'WoW')), handlePanelModal);
    assert.notEqual(getButtonHandler(lfgPanelId('lfgpm', 'raid', ROLE, 'WoW')), handlePanelButton, 'a form id is not a button');
});

test('a panel button opens the form with the activity\'s player count; a sent form with bad players is refused', async () => {
    const shown = [];
    const replies = [];
    const base = { guildId: '900000000000000999', reply: async (r) => { replies.push(r); }, showModal: async (m) => { shown.push(m.toJSON()); } };
    await handlePanelButton({ ...base, customId: lfgPanelId('lfgp', 'dungeon', ROLE, 'World of Warcraft') });
    assert.equal(shown.length, 1);
    const form = shown[0];
    assert.equal(form.custom_id, lfgPanelId('lfgpm', 'dungeon', ROLE, 'World of Warcraft'));
    const { description, component: players } = form.components[0];
    assert.equal(description, 'Including you, from 2 to 25.');
    assert.equal(players.custom_id, 'players');
    assert.equal(players.value, '5');
    await handlePanelModal({ ...base, customId: form.custom_id, fields: { getTextInputValue: (k) => (k === 'players' ? '40' : '') } });
    assert.match(replies.at(-1).content, /2 to 25/);
    await handlePanelButton({ ...base, customId: 'lfgp:heist::WoW' });
    assert.match(replies.at(-1).content, /out of date/);
});
