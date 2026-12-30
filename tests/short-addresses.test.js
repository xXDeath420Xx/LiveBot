import { wholeDashboard } from './fixtures/whole-dashboard.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SHORT } from '../dashboard/middleware/short-addresses.js';

/* Words like /login and /help lead to the page people mean (dashboard/middleware/short-addresses.js). The whole dashboard, no database or network. */
const site = await wholeDashboard();
test.after(() => site.close());

test('no word covers a page of its own', () => {
    const own = new Set(site.routes().filter((r) => r.method === 'GET' && typeof r.path === 'string').map((r) => r.path));
    assert.ok(own.size > 500, `${own.size} addresses`);
    assert.deepEqual(Object.keys(SHORT).filter((word) => own.has(word)), []);
});

test('every word leads to a page that exists, in small and capital letters', async () => {
    for (const [word, target] of Object.entries(SHORT)) {
        for (const typed of [word, `${word}/`, word.toUpperCase()]) {
            const a = await site.ask('GET', typed);
            assert.deepEqual([a.status, a.to], [302, target], typed);
        }
    }
    for (const target of new Set(Object.values(SHORT))) {
        const { status } = await site.ask('GET', target);
        assert.ok([200, 302].includes(status), `${target}: ${status}`);
    }
});

test('only whole words, and only visits', async () => {
    for (const address of ['/login/admin', '/helpers', '/constructor', '/__proto__']) assert.equal((await site.ask('GET', address)).status, 404, address);
    assert.notEqual((await site.ask('POST', '/login', { body: {} })).status, 302);
});
