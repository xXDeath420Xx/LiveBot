import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import './fixtures/stream-bot-steps.js';
import { findMade, madeList, addMissing, listensTo } from '../core/stream-bot/ready-made.js';
import { LIMITS } from '../core/stream-bot/actions.js';
import { commandDrafts as communityDrafts, seedCommands, GROUPS } from '../core/stream-bot/community/seed.js';
import { commandDrafts as viewerDrafts } from '../core/stream-bot/viewers/seed.js';
import { commandDrafts as musicDrafts } from '../core/stream-bot/music/seed.js';
import { extraDrafts } from '../core/stream-bot/extras/seed.js';
import { ECONOMY_DRAFTS, seedEconomyCommands } from '../core/stream-bot/economy/register.js';

/*
 * The ready-made chat commands on Community, Viewers, Music and Points games (SBOT-22): they were looked up by the automation's name, so
 * a renamed one was shown as "Not added" and "Add the missing commands" made a second one. No database.
 */
const ALL = [...GROUPS.flatMap((g) => communityDrafts(g)), ...viewerDrafts({ currency: 'leaves' }), ...musicDrafts({ aliases: true }), ...extraDrafts({ currencies: [{ key: 'gems' }, { key: 'shells' }] }), ...ECONOMY_DRAFTS];
const byStep = ALL.filter((d) => /\.command$/.test(d.actions[0].type));
function memory(list = []) {
    let n = 0;
    const rows = list.map((d) => ({ ...structuredClone(d), id: ++n }));
    return { rows, listAutomations: async () => rows, createAutomation: async (pid, d) => { rows.push({ ...d, id: ++n }); return n; } };
}

test('every ready-made command is still found after a new name, a new word and more steps', () => {
    assert.ok(byStep.length > 50, `${byStep.length} commands`);
    const renamed = byStep.map((d, i) => ({ ...structuredClone(d), id: i + 1, name: `My command ${i}`, enabled: i % 2 === 0,
        trigger_config: { match: { mode: 'command', text: `!word${i}` } }, actions: [{ type: 'delay', seconds: 1 }, { type: 'if', check: {}, then: [...d.actions], else: [] }] }));
    byStep.forEach((d, i) => assert.equal(findMade(d, renamed)?.id, i + 1, d.name));
    const list = madeList(byStep, renamed);
    assert.deepEqual([list[3].name, list[3].command, list[3].enabled], ['My command 3', '!word3', false], 'the page shows its own name and the word it listens to');
});

test('adding the missing ones never makes a second one, and fills in what is really missing', async () => {
    const games = communityDrafts('games');
    const store = memory([{ ...games[0], name: 'One-armed bandit', trigger_config: { match: { mode: 'command', text: '!bandit' } } }]);
    const first = await seedCommands(store, 1, 'games');
    assert.deepEqual([first.created, first.existing], [games.length - 1, 1]);
    assert.ok(!store.rows.some((a) => a.name === 'Games: !slots'), 'the renamed !slots is not made again');
    assert.equal((await seedCommands(store, 1, 'games')).created, 0);
    assert.equal((await seedEconomyCommands(store, 1)).created, ECONOMY_DRAFTS.length);
    assert.equal((await seedEconomyCommands(store, 1)).created, 0);
});

test('which one counts: the draft\'s own name first, then one that is on; another trigger or another currency is something else', () => {
    const [slots] = communityDrafts('games');
    const a = (o) => ({ ...structuredClone(slots), ...o });
    assert.equal(findMade(slots, [a({ id: 1, name: 'x' }), a({ id: 2, name: 'y', enabled: true }), a({ id: 3, name: slots.name })]).id, 3);
    assert.equal(findMade(slots, [a({ id: 1, name: 'x' }), a({ id: 2, name: 'y', enabled: true })]).id, 2);
    assert.equal(findMade(slots, [a({ id: 1, name: 'Slots by channel points', trigger_type: 'redemption', trigger_config: {} })]), null);
    const [gems, shells] = extraDrafts({ currencies: [{ key: 'gems' }, { key: 'shells' }] }).slice(-2);
    assert.equal(findMade(gems, [{ ...shells, id: 1 }]), null);
    const [tts] = communityDrafts('tts');
    assert.equal(findMade(tts, [{ ...tts, id: 4 }]).id, 4, 'one without a command step goes by its name');
    assert.equal(findMade(tts, [{ ...tts, id: 4, name: 'Thanks for the raid', trigger_type: 'raid' }]), null);
});

test('the words an automation listens to are shown as they are typed', () => {
    const chat = (match) => ({ trigger_type: 'chat', trigger_config: { match } });
    assert.equal(listensTo(chat({ mode: 'command', text: '!slots' })), '!slots');
    assert.equal(listensTo(viewerDrafts({ currency: 'leaves' })[0]), '!points, !leaves');
    assert.equal(listensTo(chat({ mode: 'regex', text: '^(?:!skip|!next\\.song)(?:\\s|$)' })), '!skip, !next.song');
    assert.equal(listensTo(chat({ mode: 'regex', text: 'gg+' })), 'gg+');
    assert.equal(listensTo({ trigger_type: 'follow', trigger_config: {} }), '');
});

test('the limit is far away, and adding stops at it', async () => {
    assert.ok(LIMITS.automations >= 1000);
    const store = { listAutomations: async () => Array.from({ length: LIMITS.automations - 1 }, (_, i) => ({ id: i, name: `a${i}`, trigger_type: 'chat', actions: [] })), createAutomation: async () => 1 };
    assert.equal((await addMissing(store, 1, communityDrafts('games'))).created, 1);
});
