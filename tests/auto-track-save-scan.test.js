import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createCacheBus } from '../core/cache-bus.js';
import { createScanRequests } from '../events/presenceUpdate.js';

/* After an auto-track rule is saved on the dashboard, the process that sees the members looks who is streaming. */
const G = '100000000000000001';

test('the dashboard asks, the bot that serves the server looks, nobody else does', () => {
    const buses = { dashboard: createCacheBus({ origin: 'dashboard' }), bot: createCacheBus({ origin: 'bot' }), worker: createCacheBus({ origin: 'worker' }) };
    const looked = [];
    const requests = {};
    for (const [name, bus] of Object.entries(buses)) {
        requests[name] = createScanRequests({
            localClient: (id) => (name === 'worker' && id === G ? { name } : null),
            scan: async (client, id) => { looked.push([client.name, id]); },
            publish: (what, args) => { for (const other of Object.values(buses)) other.receive(JSON.stringify({ o: bus.origin, n: what, a: args })); },
        });
        bus.register('events/presenceUpdate.js#scanGuildForActiveStreamers', requests[name].here);
    }
    requests.dashboard.request(G);
    assert.deepEqual(looked, [['worker', G]]);
    requests.worker.request(G);
    assert.equal(looked.length, 2, 'the process that serves the server asks nobody');
    requests.dashboard.request('2');
    assert.equal(looked.length, 2);
});

test('every save on the dashboard asks for it', () => {
    const route = fs.readFileSync(new URL('../dashboard/routes/features/auto-track.js', import.meta.url), 'utf8');
    assert.equal(route.match(/requestAutoTrackScan\(req\.guildId\)/g).length, 4);
    assert.doesNotMatch(route, /scanGuildForActiveStreamers/);
});
