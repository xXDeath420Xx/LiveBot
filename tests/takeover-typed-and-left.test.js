/**
 * Two ends of "Replace other bots":
 *   - `/takeover execute` typed as text with the words not given by name: the refusal says how to give them.
 *   - a server the bot has left: what is kept of its takeover, and what the 30-day clean-up takes.
 *
 * The typed words go through the real reader of typed options (core/universal-commands.js) into the real command.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import command, { soakPhraseMisplaced, howToGive } from '../commands/admin/takeover.js';
import { _internals } from '../core/universal-commands.js';
import { purgedOnDeparture, KEEP_AFTER_DEPARTURE, DEPARTED_DATA_GRACE_DAYS } from '../core/departed-guild-data-purge.js';
import { SAFETY_TABLES } from '../core/privacy-tables.js';

const real = pool.execute;
after(async () => { pool.execute = real; await pool.end().catch(() => {}); });

const OWNER = '600000000000000001';
const SERVER = 'The Test Hall';
const defs = command.data.toJSON().options.find((o) => o.name === 'execute').options;

/** `takeover execute <words>` as somebody types it, through to what the command answers. */
async function typed(words) {
    const args = _internals.parseOptions(defs, words.split(/\s+/).filter(Boolean));
    const said = [];
    let touched = 0;
    pool.execute = async () => { touched++; throw new Error('the database is not reached by a refusal'); };
    await command.execute({
        guild: { id: '100000000000000001', name: SERVER, ownerId: OWNER }, user: { id: OWNER },
        options: { getSubcommand: () => 'execute', getString: (name) => args[name] ?? null },
        deferReply: async () => {}, editReply: async (m) => { said.push(typeof m === 'string' ? m : JSON.stringify(m)); }, reply: async (m) => { said.push(m.content); },
    });
    return { args, said: said.join('\n'), touched };
}
const HOW = `Give each by its name: \`confirm:${SERVER}\` and \`waive-soak:SKIP SOAK\`. Typed as text that is: \`takeover execute confirm:${SERVER} waive-soak:SKIP SOAK\`.`;

test('typed without names, the words land in the wrong options: the refusal says how to give them', async () => {
    // The server name and the phrase, in a row. The words are dealt out to the options in order.
    const row = await typed(`${SERVER} SKIP SOAK`);
    assert.deepEqual(row.args, { confirm: 'The', 'waive-soak': 'Test', exclude: 'Hall SKIP SOAK' });
    assert.equal(row.said, `The words SKIP SOAK were not read as \`waive-soak\`, so nothing ran. ${HOW}`);
    assert.equal(row.touched, 0);

    // Only the phrase: it is split over `confirm` and `waive-soak`.
    const phrase = await typed('SKIP SOAK');
    assert.deepEqual(phrase.args, { confirm: 'SKIP', 'waive-soak': 'SOAK' });
    assert.equal(phrase.said, `The words SKIP SOAK were not read as \`waive-soak\`, so nothing ran. ${HOW}`);
    assert.doesNotMatch(phrase.said, /did not match/, 'it used to say the server name did not match, and nothing about the phrase');

    // A wrong name, and a phrase that is not the phrase: each refusal ends the same way.
    const name = await typed('confirm:Some Other Place');
    assert.equal(name.said, `That did not match. To run for real, type the server name exactly: **${SERVER}**. Nothing ran. ${HOW}`);
    const almost = await typed(`confirm:${SERVER} waive-soak:skip it`);
    assert.equal(almost.said, `To skip the 24h wait, \`waive-soak\` must be exactly: SKIP SOAK. Nothing was changed. Leave it empty to keep the wait. ${HOW}`);
    assert.equal(name.touched + almost.touched, 0, 'none of the refusals did anything');
});

test('given the way the refusal says, each reaches its own option', () => {
    const args = _internals.parseOptions(defs, `confirm:${SERVER} waive-soak:SKIP SOAK`.split(' '));
    assert.deepEqual(args, { confirm: SERVER, 'waive-soak': 'SKIP SOAK' });
    assert.equal(soakPhraseMisplaced(args.confirm, args['waive-soak'], args.exclude ?? null), false);
    assert.equal(howToGive(SERVER), HOW);

    assert.equal(soakPhraseMisplaced('SKIP', 'SOAK', null), true);
    assert.equal(soakPhraseMisplaced('The', 'Test', 'Hall skip   soak'), true, 'any case, any spacing');
    assert.equal(soakPhraseMisplaced(null, null, 'SKIP SOAK'), true);
    assert.equal(soakPhraseMisplaced(SERVER, null, null), false, 'a dry run or a plain live run');
    assert.equal(soakPhraseMisplaced('Skip Soakers Club', null, null), false, 'a server name that holds other words');
    assert.equal(soakPhraseMisplaced(null, null, '123, 456'), false);
});

test('a server the bot left: its takeover rows go with the rest after the 30 days, and what stays is named', () => {
    assert.equal(DEPARTED_DATA_GRACE_DAYS, 30, 'the period the privacy policy states; not changed here');
    // Keyed by server and taken by the clean-up. The scan's bots, channels and shapes have no server id: they
    // go with their scan (ON DELETE CASCADE in the schema).
    for (const t of ['guild_scans', 'takeover_profiles', 'takeover_questionnaire', 'takeover_questionnaire_links', 'orientation_config']) {
        assert.equal(purgedOnDeparture(t), true, t);
    }
    // Kept past the 30 days, each by a rule written down where the clean-up reads it. Reported, not changed.
    assert.equal(purgedOnDeparture('guild_retire_state'), false);
    assert.match(KEEP_AFTER_DEPARTURE.guild_retire_state, /retire tooling state/);
    assert.equal(purgedOnDeparture('guild_bot_mapping'), false);
    assert.equal(purgedOnDeparture('takeover_archived_messages'), false);
    assert.ok(SAFETY_TABLES.has('takeover_archived_messages'), 'classed with the safety records');
});
