#!/usr/bin/env node
// scripts/ci/tap-empty-files.mjs TAPFILE: fail when a test file ran no tests.
//
// In node --test's TAP output each test appears under its own name. A test FILE appears under its path only when it
// produced no test results of its own, which is what a file that crashed while loading looks like. Such a crash can
// even end with exit code 0 (utils/logger.js hands uncaught exceptions to winston, exitOnError: false), and the run
// then counted the file as passed with none of its tests run. Prints those files and exits 1.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The test files a TAP report lists under their own path: files that produced no tests. */
export function emptyFiles(tap) {
    const files = [];
    for (const line of String(tap).split(/\r?\n/)) {
        const m = /^(?:not ok|ok) \d+ - (tests\/\S+\.test\.m?js)\s*(?:#.*)?$/.exec(line);
        if (m) files.push(m[1]);
    }
    return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const file = process.argv[2];
    if (!file) {
        console.error('usage: node scripts/ci/tap-empty-files.mjs TAPFILE');
        process.exit(2);
    }
    const empty = emptyFiles(fs.readFileSync(file, 'utf8'));
    if (empty.length) {
        console.error(`${empty.length} test file(s) ran no tests (most likely they crashed while loading; run one alone to see why):`);
        for (const f of empty) console.error(`  ${f}`);
        process.exit(1);
    }
    console.log('every test file ran its tests');
}
