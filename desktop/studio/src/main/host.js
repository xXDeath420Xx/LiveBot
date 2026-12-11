'use strict';
/*
 * Who is hosting Studio (Task 2.1). In the normal Electron app nothing changes. The all-in-one CertiFried Studio app runs
 * Studio's engine headless ("studio-engine") and sets CF_STUDIO_HOST=app and CF_STUDIO_HOST_EXE=<its exe path>.
 *
 *   HOST            'app' when CF_STUDIO_HOST is 'app', otherwise 'electron'
 *   isApp(env?)     the same check against a given environment (tests)
 *   hostExeName(env?) basename of CF_STUDIO_HOST_EXE ('' when unset): the app's own exe, which Studio never closes
 */
const path = require('node:path');

const isApp = (env = process.env) => env.CF_STUDIO_HOST === 'app';
const HOST = isApp() ? 'app' : 'electron';
const hostExeName = (env = process.env) => {
    const exe = env.CF_STUDIO_HOST_EXE;
    return typeof exe === 'string' && exe ? path.win32.basename(exe) : '';
};

module.exports = { HOST, isApp, hostExeName };
