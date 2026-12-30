/**
 * Routes of dashboard/server.js, run as they are. That file starts a whole server, so the block with the routes is cut out between two
 * pieces of its text and runs with the stand-ins named in `known` for whatever it uses from the rest of the file. import() of our own
 * modules works as it does there. Only the route's own function runs, not what stands before it.
 *
 *   const go = dashboardRoutes({ from: "app.post('/manage/:guildId/add-purge'", to: '// SMART PURGE', known: { pool, logger } });
 *   await go('post /manage/:guildId/add-purge', { params: { guildId }, body })      → { status, json, to }   (to: where it redirects)
 */
import fs from 'node:fs';

const FILE = new URL('../../dashboard/server.js', import.meta.url);
const VERBS = ['get', 'post', 'put', 'patch', 'delete'];

export function dashboardRoutes({ from, to, known = {} }) {
    const source = fs.readFileSync(FILE, 'utf8').replace(/\r\n/g, '\n');
    const start = source.indexOf(from), end = source.indexOf(to, start + from.length);
    if (start < 0 || end < 0) throw new Error(`not in dashboard/server.js: ${start < 0 ? from : to}`);
    const block = source.slice(source.lastIndexOf('\n', start) + 1, source.lastIndexOf('\n', end) + 1)
        .replace(/\bimport\((['"])(\.\.?\/[^'"]+)\1\)/g, 'load($1$2$1)');
    const routes = new Map();
    const app = Object.fromEntries(VERBS.map((verb) => [verb, (path, ...handlers) => { routes.set(`${verb} ${path}`, handlers.at(-1)); }]));
    const names = { app, checkAuth: null, checkGuildAdmin: null, refuseGiven: async () => null, refusePanel: async () => null, refuseNewRewards: async () => null, client: null, load: (file) => import(new URL(file, FILE).href), ...known };
    new Function(...Object.keys(names), block)(...Object.values(names));   // our own source, with the stand-ins for its imports

    return async function go(route, { params = {}, body = {}, query = {}, user = { id: '300000000000000001', username: 'kestrel', guilds: [] }, guild = null } = {}) {
        const answer = { status: 200, json: null, to: null };
        const res = {
            status: (s) => { answer.status = s; return res; }, json: (j) => { answer.json = j; return res; }, send: (t) => { answer.json = t; return res; },
            redirect: (url) => { answer.to = url; return res; }, type: () => res, set: () => res,
        };
        const handler = routes.get(route);
        if (!handler) throw new Error(`no such route in this block: ${route}. It has ${[...routes.keys()].join(', ')}`);
        await handler({ params, body, query, user, headers: {}, guildObject: guild, get: () => '', is: () => false, accepts: () => 'json' }, res);
        await new Promise((r) => setImmediate(r));   // what the route goes on with after it has answered
        return answer;
    };
}
