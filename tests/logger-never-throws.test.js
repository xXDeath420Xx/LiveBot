// A log line must never break what it reports on. A poll with an empty duration could not be made on the dashboard: the log line about it threw.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import logger from '../utils/logger.js';

const circular = {}; circular.self = circular;

test('nothing a log line carries can throw', () => {
    for (const meta of [{ duration: '' }, { duration: '30m' }, { duration: null }, { duration: NaN }, { duration: 1234.5 }, { userId: '1', duration: undefined }, circular, { method: 'GET', url: null, statusCode: 'x' }]) {
        for (const level of ['info', 'warn', 'error']) assert.doesNotThrow(() => logger[level]('[Test] a line with odd details', meta));
    }
});
