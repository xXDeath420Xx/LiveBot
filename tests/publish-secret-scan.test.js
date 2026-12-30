/* The scan of what goes public (scripts/publish/secret-scan.mjs): an address of a machine is found however it is written. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const tool = path.join(import.meta.dirname, '../scripts/publish/secret-scan.mjs');

/** The lines the scan reports for a file with these lines. */
function reported(lines, name = 'app.js') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-'));
    fs.writeFileSync(path.join(dir, name), lines.join('\n'));
    const r = spawnSync(process.execPath, [tool, '--root', dir], { encoding: 'utf8' });
    fs.rmSync(dir, { recursive: true });
    return r.stdout.split('\n').filter(Boolean).map((l) => { const [, n, rule] = l.match(/:(\d+)\s+(\S+)$/); return `${n} ${rule}`; }).sort();
}
// Put together here, so that this file does not hold one.
const IP4 = [93, 184, 215, 14].join('.'), IP6 = ['2606', '2800', '220', '1', '', '1946'].join(':'), PREFIX = ['2606', '2800', '220', '1', ''].join(':');

test('an address is found in a sentence, in a regular expression, in a url and as a prefix', () => {
    assert.deepEqual(reported([
        `const HOST = '${IP4}';`,
        `# log in with ssh me@${IP4}.`,
        `if (/^(${IP4.replaceAll('.', '\\.')}|x)/.test(ip)) return;`,
        `const v6 = '${IP6}';`,
        `const net = "${PREFIX}:/64";`,
        `const url = 'https://${IP4}/x';`,
    ]), ['1 public-ip', '2 public-ip', '3 public-ip', '4 public-ip', '5 public-ip', '6 public-ip']);
});

test('documentation and private addresses, versions and times are not addresses of ours', () => {
    assert.deepEqual(reported([
        "const a = ['203.0.113.9', '198.51.100.7', '192.168.1.20', '10.0.0.1', '127.0.0.1'];",
        "const b = ['2001:db8::1', '2001:db8:1:2::/64', '::1', 'fe80::1'];",
        "const at = '21/Nov/2026:09:09:57 +0000', and = '2026:09:21:57';",
        "const version = '1.2.3'; const sum = 'ab:cd:ef:01'; const ua = 'Chrome/120.0.0.0 Safari/537.36';",
        "const css = 'a::before{content:\"x\"}'; const t = '12:30:45';",
    ]), []);
});
