// tests/fixtures/flush-before-exit.js: in a node --test child, process.exit() waits for stdout before exiting,
// keeps the exit code, and the preload changes nothing outside a test child.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const preload = path.join(root, 'tests/fixtures/flush-before-exit.js');

function runNode(code, context) {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    if (context) env.NODE_TEST_CONTEXT = context;
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', preload, '-e', code], { env, stdio: ['ignore', 'pipe', 'inherit'] });
        let bytes = 0;
        let text = '';
        child.stdout.on('data', (d) => { bytes += d.length; if (text.length < 200) text += d.toString(); });
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, bytes, text }));
    });
}

test('in a test child, everything written before process.exit() arrives, and the exit code is kept', async () => {
    const r = await runNode("process.stdout.write('x'.repeat(4_000_000)); process.exit(3);", 'child-v8');
    assert.equal(r.status, 3);
    assert.equal(r.bytes, 4_000_000);
});

test('process.exit() with no code keeps process.exitCode', async () => {
    const r = await runNode("process.exitCode = 2; process.stdout.write('ok'); process.exit();", 'child-v8');
    assert.equal(r.status, 2);
    assert.equal(r.text, 'ok');
});

test('outside a test child the preload leaves process.exit alone', async () => {
    const r = await runNode("process.stdout.write(process.exit.name); process.exit(0);", null);
    assert.equal(r.status, 0);
    assert.notEqual(r.text, 'exitAfterFlush');
    const c = await runNode("process.stdout.write(process.exit.name); process.exit(0);", 'child-v8');
    assert.equal(c.text, 'exitAfterFlush');
});
