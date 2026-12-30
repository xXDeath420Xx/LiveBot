// A suggestion sent anonymously becomes a forum post, and the log of that post must not say for whom the bot made it.
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { world, ANA, BEN, ME } from './fixtures/log-world.js';
import { _reset } from '../utils/audit-log-correlator.js';
import { actionNotes } from '../core/rest-delete-hook.js';
import { changeWords, noteKeys } from '../core/action-notes.js';
import { getRequester, requesterOf, runWithCorrelation } from '../core/correlation.js';
import { submitSuggestion } from '../core/suggestion-review.js';
import SuggestionManager from '../core/suggestion-manager.js';
import threadCreate from '../events/threadCreate.js';

const FORUM = '300000000000000055';
let posts = 0;

/** Ana sends a suggestion with /engage suggest submit; it becomes a post in a forum channel. Returns all the log says. */
async function suggested(anonymous) {
    _reset();
    const text = `Softer chairs ${++posts}`, POST = `30000000000000010${posts}`;
    const w = world({ answer: (sql) => (/INSERT INTO suggestions /.test(sql) ? [{ insertId: posts }] : null) });
    let post = null;
    const forum = w.channel(FORUM, 'suggestions', {
        type: 15, availableTags: [],
        threads: {
            create: async ({ name }) => {
                // What core/rest-delete-hook.js notes about this request.
                await actionNotes.put([noteKeys.made(FORUM, 'thread', name)], { botId: ME, ...changeWords('core/suggestion-manager.js', getRequester()) });
                post = { id: POST, name, parentId: FORUM, parent: forum, ownerId: ME, guild: w.guild, client: w.client };
                return post;
            },
        },
    });
    w.guild.channels.cache.set(FORUM, forum);
    const ana = w.guild.members.cache.get(ANA).user;
    const interaction = { user: ana, commandName: 'engage', isChatInputCommand: () => true, options: { getSubcommandGroup: () => 'suggest', getSubcommand: () => 'submit' } };
    await runWithCorrelation(null, () => submitSuggestion({
        client: w.client, guild: w.guild, user: ana, text, anonymous,
        config: { enabled: 1, suggestions_channel_id: FORUM, allow_anonymous: 1, require_approval: 0 },
    }), requesterOf(interaction));
    w.entry({ action_type: 110, user_id: ME, target_id: POST });
    await threadCreate.execute(post);
    return JSON.stringify([w.cards(), w.rows]);
}

test('a suggestion with a name: the log says for whom the bot made the post', async () => {
    assert.match(await suggested(false), new RegExp(ANA));
});

test('a suggestion sent anonymously: the log does not say for whom the bot made the post', async () => {
    const said = await suggested(true);
    assert.match(said, /Softer chairs/, 'the post is logged');
    assert.doesNotMatch(said, new RegExp(ANA));
});

test('an anonymous suggestion that somebody approves: the one who approved is known to the request, the sender never is', async () => {
    const seen = [];
    const w = world();
    const forum = w.channel(FORUM, 'suggestions', { type: 15, availableTags: [], threads: { create: async () => { seen.push(getRequester()?.userId ?? null); return { id: '300000000000000109' }; } } });
    w.guild.channels.cache.set(FORUM, forum);
    const manager = new SuggestionManager(w.client);
    for (const asks of [BEN, ANA]) {
        await runWithCorrelation(null, () => manager.postSuggestion(w.guild, FORUM, { id: 9 }, 'Softer chairs', { id: ANA }, true, 'open'), { userId: asks, via: 'dashboard' });
    }
    assert.deepEqual(seen, [BEN, null]);
});
