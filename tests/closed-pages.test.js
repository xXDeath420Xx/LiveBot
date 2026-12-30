// Two things that were open to anybody and are not any more (29 December 2026): the list of the servers the bot is in, and a page with novels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('nothing writes the list of servers into the public folder', () => {
    assert.match(read('refresh-guild-ids.sh'), /writeFileSync\(\\"data\/guild-ids\.json\\"/);
    assert.ok(!fs.existsSync(path.join(root, 'dashboard/public/api/guild-ids.json')));
    assert.match(read('scripts/internal-git/exclude.txt'), /^\/data\/guild-ids\.json$/m);
});

test('the novels have no address', () => {
    assert.doesNotMatch(read('dashboard/server.js'), /app\.(get|use)\(['"]\/(E-Book1|ebook)/);
});
