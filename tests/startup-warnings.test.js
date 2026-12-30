import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Warnings at startup mean something: a helper file next to the commands is not a broken command, and a custom-bot
 * worker has no main bot whose reminders could be missing. Both were reported at every start and hid real warnings.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // some command modules need one to load
const { commandModuleKind } = await import('../core/command-registration.js');
const { initReminderScheduler } = await import('../jobs/reminder-scheduler.js');
const { default: logger } = await import('../utils/logger.js');
const { default: pool } = await import('../utils/db.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
test.after(async () => { delete global.botManager; await pool.end().catch(() => {}); });

test('every file under commands/ is a command or a helper, none a command that cannot run', async () => {
    const kinds = {};
    for (const folder of fs.readdirSync(path.join(root, 'commands'))) {
        if (!fs.statSync(path.join(root, 'commands', folder)).isDirectory()) continue;
        for (const f of fs.readdirSync(path.join(root, 'commands', folder)).filter(x => x.endsWith('.js'))) {
            kinds[`${folder}/${f}`] = commandModuleKind(await import(`../commands/${folder}/${f}`));
        }
    }
    assert.deepEqual(Object.keys(kinds).filter(f => kinds[f] === 'broken'), []);
    assert.equal(kinds['admin/admin-vcsounds-handler.js'], 'helper');
    assert.equal(kinds['tools/help.js'], 'command');
});

test('a command without execute is still reported', () => {
    assert.equal(commandModuleKind({ default: { data: {} } }), 'broken');
    assert.equal(commandModuleKind({ data: {}, run: () => {} }), 'broken');
    assert.equal(commandModuleKind({ handleSet: () => {} }), 'helper');
    assert.equal(commandModuleKind({ default: { data: {}, execute: () => {} } }), 'command');
});

test('reminders: a worker without the main bot starts its own bots and warns about nothing', () => {
    const warned = [];
    const started = [];
    const real = logger.warn;
    logger.warn = (m) => { warned.push(m); };
    const bot = (name) => ({ reminderManager: { startScheduler: () => { started.push(name); } } });
    try {
        global.botManager = { clients: new Map([['b1', bot('b1')], ['b2', bot('b2')]]) };
        initReminderScheduler(null);
        assert.deepEqual([started, warned], [['b1', 'b2'], []]);
        initReminderScheduler({});
        assert.equal(warned.length, 1, 'a main bot without its manager is a real problem');
    } finally { logger.warn = real; }
});
