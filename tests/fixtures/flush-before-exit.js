// Preload for `node --test --test-force-exit` (CI, tests/ci-list.txt, and core/autofix/apply.js TEST_ARGS):
//   node --import ./tests/fixtures/flush-before-exit.js --test --test-force-exit ...
//
// Each test file runs in a child process that reports its results to the runner over a stdout pipe. On Linux
// writes to a pipe are asynchronous, and --test-force-exit (or a test's own process.exit() in test.after) ends the
// child with process.exit() while the last results can still be queued. The runner then never sees those tests: they
// vanish from the totals and the run still says "fail 0" (run to run the CI list counted 3604 to 3668 tests), and a
// report cut part-way can fail the file instead. Measured 2026-11-30 on reaction-role-panel-embed.test.js (40 tests),
// 32 loaded runs each way: without this preload 4 to 7 runs reported 18 to 39 tests; with it all 32 reported 40.
// It is the likely cause of the intermittent "Bot and dashboard (DB-free tests)" failures (runs 299, 315, 320, 327, 331).
//
// The fix: in a test-runner child only, process.exit() first lets stdout drain (an empty write's callback runs after
// everything queued before it), then exits with the same code. A ref'd 5 s timer still exits if stdout never drains.
// The parent runner process and anything not run by node --test are untouched.
if (process.env.NODE_TEST_CONTEXT === 'child-v8') {
    const realExit = process.exit.bind(process);
    let exiting = false;
    process.exit = function exitAfterFlush(code) {
        if (exiting) return realExit(code);
        exiting = true;
        if (code !== undefined) process.exitCode = code;
        setTimeout(() => realExit(process.exitCode), 5000);
        process.stdout.write('', () => realExit(process.exitCode));
    };
    // utils/logger.js gives uncaught exceptions to winston with exitOnError: false, so in a test file that imports it
    // (directly or through the code under test) a throw while loading ended the child with exit code 0 and no tests,
    // and the runner counted the file as passed. Restore Node's own behaviour in test children: print it and fail.
    process.on('uncaughtException', (error) => {
        process.stderr.write(`Uncaught exception in a test file: ${error?.stack || error}\n`);
        process.exit(1);
    });
}
