import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { backupBefore } from '../utils/backup-utils.js';

/*
 * COM-35: the server is saved before "Replace other bots" or the server tune-up changes anything, and when that fails
 * nothing is changed. A takeover runs over several days, so one backup covers a week of it.
 */

const guild = { id: '100000000000000001', client: { user: { id: '9' } } };
function db({ last = null, broken = false } = {}) {
    const saved = [];
    return { saved, async execute(sql, params) {
        if (broken) throw new Error('disk full');
        if (/^SELECT id/.test(sql)) return [last && params[1] === 'Before replacing other bots %' && last.at > params[2] ? [last] : []];
        saved.push(params); return [{ insertId: 40 + saved.length }];
    } };
}
const now = () => Math.floor(Date.now() / 1000);

test('saves the server under a name that says before what', async () => {
    const d = db();
    assert.equal(await backupBefore(guild, { label: 'tune-up', by: '7', db: d, snapshotOf: async () => ({ version: 5 }) }), 41);
    const [guildId, name, json, by] = d.saved[0];
    assert.equal(guildId, guild.id);
    assert.match(name, /^Before tune-up \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    assert.equal(json, '{"version":5}');
    assert.equal(by, '7');
});

test('one backup is enough while it is young, then the next one is made', async () => {
    const opts = { label: 'replacing other bots', withinMs: 7 * 86_400_000, snapshotOf: async () => ({}) };
    const young = db({ last: { id: 12, at: now() - 3 * 86_400 } });
    assert.equal(await backupBefore(guild, { ...opts, db: young }), 12);
    assert.equal(young.saved.length, 0);
    const old = db({ last: { id: 12, at: now() - 8 * 86_400 } });
    assert.equal(await backupBefore(guild, { ...opts, db: old }), 41);
});

test('a failed backup stops the tool, in words for people', async () => {
    await assert.rejects(backupBefore(guild, { label: 'replacing other bots', withinMs: 1, db: db({ broken: true }), snapshotOf: async () => ({}) }),
        (e) => e.forPeople && /nothing was changed/.test(e.message));
    await assert.rejects(backupBefore(guild, { label: 'tune-up', db: db(), snapshotOf: async () => { throw new Error('no'); } }), /nothing was changed/);
});

test('every way a takeover changes a server saves it first', () => {
    const src = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    const before = (file, name, change) => {
        const body = src(file).split(`export async function ${name}(`)[1].split('\nexport ')[0];
        const at = body.indexOf('backupBeforeTakeover(');
        assert.ok(at > 0 && at < body.indexOf(change), `${name} saves the server before ${change}`);
    };
    before('core/takeover-manager.js', 'apply', 'await runStep(');
    before('core/takeover-manager.js', 'postPanels', 'manager.createReactionPanel(');
    before('core/takeover-manager.js', 'executeAll', 'outcome: await a.run()');
    before('core/takeover-catalogue.js', 'applyCatalogue', 'await spec.apply(');
    before('core/bot-retirement.js', 'retire', 'member.kick(');
});
