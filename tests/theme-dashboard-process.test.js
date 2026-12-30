/*
 * What a page posts has the server's own embed colours. The dashboard runs in processes of its own (services/dashboard/run.js), and there the
 * colours were never read: posts from the Tickets and Leveling pages came out in the default ones.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('every process that posts for a server reads the colours before it starts', () => {
    const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    const dashboard = read('services/dashboard/run.js');
    const loaded = dashboard.search(/guild-theme\.js'\)\)\.loadThemes\(\)/);
    assert.ok(loaded > dashboard.indexOf('startCacheBus('), 'after the cache bus, so a change on another process is heard');
    assert.ok(loaded < dashboard.indexOf('dashboard.start('), 'before the first page is served');
    assert.match(read('index.js'), /await loadThemes\(\)/);
});
