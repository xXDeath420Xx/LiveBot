import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { deleteUserData, setGamePrivacyForTests, setStreamBotPrivacyForTests } from '../core/privacy-manager.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // the Spotify part of a deletion loads the module that reads it

/*
 * The record of a deletion is what keeps an older server backup from bringing the member back (core/backup-guards.js). A
 * deletion that could not be written down must therefore not say that everything is done.
 */
test('a deletion whose record cannot be saved is reported as not finished, so the member runs it again', async (t) => {
    const ANA = '400000000000000001';
    let down = true;
    const lists = [{ guild_id: '100000000000000001', list: JSON.stringify([{ userId: ANA, roles: [] }]) }];
    const saved = [];
    const answer = async (sql, params) => {
        if (/privacy_actions_log/.test(sql)) { if (down) throw new Error('database is away'); saved.push(params); }
        if (/backup_restore_data LIKE/.test(sql)) return [lists];
        return [/^\s*SELECT/.test(sql) ? [] : { affectedRows: 0 }];
    };
    t.mock.method(pool, 'execute', answer);
    t.mock.method(pool, 'query', answer);
    setGamePrivacyForTests({ deleteFor: async () => ({ deleted: {}, anonymised: {} }) });
    setStreamBotPrivacyForTests({ viewerAccounts: async () => [], deleteFor: async () => ({ deleted: {} }) });

    assert.deepEqual((await deleteUserData(ANA)).failed, ['privacy_actions_log']);
    down = false;
    const done = await deleteUserData(ANA);
    assert.deepEqual(done.failed, []);
    assert.equal(done.deleted.guild_settings, 1, 'also out of the roles a restored backup keeps for people who rejoin');
    assert.deepEqual(saved[0].slice(0, 2), [ANA, 'delete']);
});
