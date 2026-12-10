import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/*
 * Replacing CannaFriend switches Cannabis Community on for the server (it is off by default), instead of claiming
 * "standing commands, already deployed". Source checks: the plan and apply need a live guild and database.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manager = readFileSync(path.join(root, 'core/takeover-manager.js'), 'utf8');

test('FEATURES.cannabis is a config feature, not a standing command', async () => {
    // Lazy import: a failure must fail the test, not be masked by --test-force-exit.
    const { FEATURES } = await import('../core/takeover-bots.js');
    assert.equal(FEATURES.cannabis.kind, 'config');
    assert.match(FEATURES.cannabis.replacement, /switched on for this server/);
});

test('plan step cannabis_ready reads the switch and says it is off by default', () => {
    const i = manager.indexOf("push('cannabis_ready'");
    assert.ok(i > 0, 'cannabis_ready step exists');
    const block = manager.slice(i, manager.indexOf('// ── Moderation', i));
    assert.match(block, /done:\s*await isFeatureOn\('cannabis', guildId\)/);
    assert.match(block, /Switches on Cannabis Community for this server \(it is off by default\)/);
    assert.doesNotMatch(block, /already deployed/);
});

test('apply: cannabis_ready enables the feature, split from emoji_ready', () => {
    const i = manager.indexOf("case 'cannabis_ready':");
    assert.ok(i > 0, 'case exists');
    const rest = manager.slice(i);
    const body = rest.slice(0, rest.indexOf('case ', 10));
    assert.match(body, /enableOptInFeature\(g, 'cannabis', 'takeover'\)/);
    assert.doesNotMatch(manager, /case 'emoji_ready':\s*case 'cannabis_ready':/);
});
