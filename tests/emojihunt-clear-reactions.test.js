// H-878: clear only a hunt's own reactions when it ends: the spots, and members' guesses noted during the
// hunt (one member at a time). 🥚 reactions that were on messages before the hunt must stay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { clearHuntReactions, MAX_GUESSES_PER_HUNT } from '../core/emoji-hunt-manager.js';
import { DEFAULTS } from '../core/bgames-settings.js';

const EGG = '🥚';

/** A fake channel set: messages with reactions; each reaction has a set of user ids. */
function world(spec, { manageMessages = true } = {}) {
    const calls = { removeAll: [], removeUser: [] };
    const channels = new Map();
    for (const [chId, msgs] of Object.entries(spec)) {
        const messages = new Map();
        for (const [msgId, users] of Object.entries(msgs)) {
            const set = new Set(users);
            const reaction = {
                emoji: { id: null, name: EGG },
                async remove() {
                    if (!manageMessages) { const e = new Error('Missing Permissions'); e.code = 50013; throw e; }
                    calls.removeAll.push(msgId); set.clear();
                },
                users: {
                    async remove(uid) {
                        if (uid !== 'bot' && !manageMessages) { const e = new Error('Missing Permissions'); e.code = 50013; throw e; }
                        calls.removeUser.push(`${msgId}:${uid}`); set.delete(uid);
                    },
                },
            };
            messages.set(msgId, { id: msgId, users: set, reactions: { cache: { find: fn => (set.size && fn(reaction) ? reaction : undefined) } } });
        }
        channels.set(chId, { messages: { fetch: async id => messages.get(id) ?? Promise.reject(new Error('Unknown Message')) }, _m: messages });
    }
    const guild = { id: 'g1', channels: { cache: { get: id => channels.get(id) } } };
    const client = { user: { id: 'bot' }, channels: { fetch: async () => null } };
    return { guild, client, calls, channels };
}

function fakeDb(guessRows) {
    const executed = [];
    return {
        executed,
        async execute(sql, params) {
            executed.push({ sql, params });
            if (/^SELECT channel_id, message_id, user_id FROM emoji_hunt_guesses/.test(sql)) return [guessRows];
            return [{ affectedRows: 1 }];
        },
    };
}

const hunt = {
    id: 2, hunt_count: 7, target_emoji: EGG,
    emojis_json: JSON.stringify([
        { i: 0, ch: 'c1', msg: 'spot1', placed: 1, claims: ['u9'] },
        { i: 1, ch: 'c1', msg: 'spot2', placed: 1, claims: [] },
        { i: 2, ch: null, msg: null, placed: null, claims: [] },
    ]),
};

test('spots lose the emoji entirely; a guess is removed only for the member who guessed', async () => {
    const w = world({
        c1: {
            spot1: ['bot', 'u9', 'u3'],
            spot2: ['bot', 'u4'],
            old: ['u1', 'u2'],          // u1 reacted before the hunt; u2 guessed during it
            guessed: ['u5'],
        },
    });
    const db = fakeDb([
        { channel_id: 'c1', message_id: 'old', user_id: 'u2' },
        { channel_id: 'c1', message_id: 'guessed', user_id: 'u5' },
        { channel_id: 'c1', message_id: 'spot2', user_id: 'u4' },   // on a spot: covered by the spot clear
    ]);
    const r = await clearHuntReactions(w.guild, w.client, hunt, db);
    assert.deepEqual(r, { spots: 2, guesses: 2, failed: 0, noPermission: false });
    assert.deepEqual(w.calls.removeAll.sort(), ['spot1', 'spot2']);
    assert.deepEqual(w.calls.removeUser.sort(), ['guessed:u5', 'old:u2']);
    assert.deepEqual([...w.channels.get('c1')._m.get('old').users], ['u1'], 'the reaction from before the hunt stays');
    assert.ok(db.executed.some(e => /^DELETE FROM emoji_hunt_guesses WHERE hunt_id = \?/.test(e.sql)), 'noted guesses are dropped once cleared');
    assert.deepEqual(db.executed.find(e => /^SELECT/.test(e.sql)).params, [2, 7], 'only this run of the hunt');
});

test('without Manage Messages: only the bot\'s own reactions go, guesses are kept for a retry', async () => {
    const w = world({ c1: { spot1: ['bot', 'u9'], spot2: ['bot'], old: ['u1', 'u2'] } }, { manageMessages: false });
    const db = fakeDb([{ channel_id: 'c1', message_id: 'old', user_id: 'u2' }]);
    const r = await clearHuntReactions(w.guild, w.client, hunt, db);
    assert.equal(r.noPermission, true);
    assert.equal(r.guesses, 0);
    assert.ok(w.calls.removeUser.every(c => c.endsWith(':bot')), 'only the bot removed its own');
    assert.ok(!db.executed.some(e => /^DELETE/.test(e.sql)), 'guesses kept so a retry can remove them');
    assert.deepEqual([...w.channels.get('c1')._m.get('old').users].sort(), ['u1', 'u2']);
});

test('deleted messages are skipped, not fatal', async () => {
    const w = world({ c1: { spot2: ['bot'] } });
    const r = await clearHuntReactions(w.guild, w.client, hunt, fakeDb([{ channel_id: 'c1', message_id: 'gone', user_id: 'u2' }]));
    assert.equal(r.spots, 1);
    assert.equal(r.guesses, 0);
    assert.equal(r.failed, 0);
});

test('wiring: guesses are noted for live hunts only, cleanup is on by default and reachable by staff', () => {
    assert.equal(DEFAULTS.emojihunt.clear_reactions, true);
    assert.ok(MAX_GUESSES_PER_HUNT >= 100);
    const src = readFileSync(new URL('../core/emoji-hunt-manager.js', import.meta.url), 'utf8');
    assert.match(src, /if \(liveSpots\.get\(messageId\) !== guildId\) \{\n\s+await recordGuess\(reaction, user\)/);
    assert.match(src, /if \(!h \|\| !h\.channels\.has\(String\(reaction\.message\.channelId\)\)\) return false;/);
    assert.match(src, /if \(s\.clear_reactions\) \{\n[^\n]*\n\s+clearHuntReactions\(guild, client, hunt\)/);
    const spec = readFileSync(new URL('../core/feature-config-spec.js', import.meta.url), 'utf8');
    assert.match(spec, /key: 'clear_reactions', label: 'Clear all hunt reactions when a hunt ends'/);
    const arcade = readFileSync(new URL('../commands/games/arcade.js', import.meta.url), 'utf8');
    assert.match(arcade, /case 'clear': return emojihuntHandler\.handleClear\(interaction\);/);
    const mig = readFileSync(new URL('../migrations/545_emoji_hunt_guesses.js', import.meta.url), 'utf8');
    assert.match(mig, /PRIMARY KEY \(hunt_id, hunt_count, message_id, user_id\)/);
});
