/**
 * The dashboard's EJS view engine, with a template cache that can be dropped without a restart.
 *
 * Before this the engine read and compiled every template (and every include of every
 * template) on every request; whether Express also cached depended on NODE_ENV.
 *
 * Now:
 *   - each template is compiled once and kept until reload(); DASHBOARD_VIEW_CACHE=0
 *     turns the cache off (every render recompiles, as before)
 *   - include() resolves exactly as it always did: caller-relative first, then from views/
 *   - local stylesheet, script and picture references in the template source (href="/css/x.css",
 *     src="/js/x.js", src="/images/x.png") get ?v=<hash of the file's content> added at compile time, so a changed
 *     file gets a new URL (Cloudflare caches /css and /js by URL) and an unchanged one keeps
 *     its URL across restarts; references that already carry a query string are left alone
 *   - every view has SITE_NAME and siteTitle() (core/names.js), so no page writes the site's name into its title itself, and
 *     cfTime() for a moment (time-tag.js)
 *   - a page gets the helper scripts it uses, itself or through one of its own scripts (HELPERS below), so no page can forget one
 *   - reload() drops compiled templates, include resolutions, asset hashes and ejs's own cache. The dashboard calls it when scripts/reload-dashboard.mjs drops
 *     a request (services/dashboard-reload.js); that is how a views/public-only deploy goes
 *     live without restarting the bots.
 *
 * Used by server.js, tests/view-engine.test.js and scripts/visual-check.mjs.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import ejs from 'ejs';
import { SITE_NAME, siteTitle } from '../../core/names.js';
import { cfTime } from './time-tag.js';

// href="/css/x.css", src="/js/y.js" or src="/images/z.png" with no query string, nothing dynamic inside the URL.
const ASSET_REF = /(\s(?:href|src)=")(\/(?:css|js|img|images|icons)\/[^"?#<>\s]+\.(?:css|js|png|webp|jpe?g|svg|gif))"/g;

/** The scripts a page gets because it uses them. They stand in its head, before the scripts that call them, so they are not deferred. */
const HELPERS = [
    { url: '/js/cf-time.js', inPage: /data-cf-time|\bCFTime\b/, inScript: /\bCFTime\b/ },                         // moments in the reader's own time
    { url: '/js/cf-dialog.js', inPage: /\bCFDialog\b|\sdata-(?:ask|secret)\b/, inScript: /\bCFDialog\b/,     // questions, and fields with a key in them
        // A form with a question before it must never go without one: when the file did not load, the browser asks.
        after: `<script>document.addEventListener('submit',function(e){if(window.CFDialog)return;var f=e.target,b=e.submitter,n=b&&b.hasAttribute('data-ask')?b:f,q=n.getAttribute('data-ask')?[n.getAttribute('data-ask'),n.getAttribute('data-ask-text')]:f.cfAsk&&(f.cfAsk()||[])[0]?[f.cfAsk()[0]]:null;if(q&&!window.confirm(q.filter(Boolean).join('\\n\\n'))){e.preventDefault();e.stopImmediatePropagation();}},true);</script>` },
];

/** Template source with ?v=<hash> on every local css/js reference whose file exists. */
export function versionAssetRefs(source, hashFor) {
    return String(source).replace(ASSET_REF, (whole, open, url) => {
        const v = hashFor(url);
        return v ? `${open}${url}?v=${v}"` : whole;
    });
}

/** First 10 hex of the sha1 of a file under publicDir, or null (missing, or outside publicDir). */
export function fileHash(publicDir, urlPath) {
    const root = path.resolve(publicDir);
    const file = path.resolve(root, '.' + urlPath);
    if (!file.startsWith(root + path.sep)) return null;
    try {
        return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
    } catch {
        return null;
    }
}

export function createViewEngine({ viewsDir, publicDir = null, cache = process.env.DASHBOARD_VIEW_CACHE !== '0' } = {}) {
    if (!viewsDir) throw new Error('createViewEngine: viewsDir is required');
    const compiled = new Map();   // absolute template path -> template function
    const resolved = new Map();   // `${callerDir}\0${name}` -> absolute template path
    const hashes = new Map();     // '/css/x.css' -> hash | null
    const sources = new Map();    // '/js/x.js' -> { helpers, imports }: what one of our script files uses
    let generation = 1;
    let reloadedAt = Date.now();

    const hashFor = (url) => {
        if (!publicDir) return null;
        if (cache && hashes.has(url)) return hashes.get(url);
        const v = fileHash(publicDir, url);
        if (cache) hashes.set(url, v);
        return v;
    };

    function load(file) {
        if (cache) {
            const hit = compiled.get(file);
            if (hit) return hit;
        }
        const fn = ejs.compile(versionAssetRefs(fs.readFileSync(file, 'utf8'), hashFor), { filename: file, views: [viewsDir] });
        if (cache) compiled.set(file, fn);
        return fn;
    }

    function resolveInclude(callerFile, name) {
        const callerDir = callerFile ? path.dirname(callerFile) : viewsDir;
        const key = `${callerDir}\0${name}`;
        if (cache && resolved.has(key)) return resolved.get(key);
        const ext = name.endsWith('.ejs') ? '' : '.ejs';
        let full = path.resolve(callerDir, name + ext);
        if (!fs.existsSync(full)) full = path.resolve(viewsDir, name + ext);
        if (cache) resolved.set(key, full);
        return full;
    }

    /** Render a template file with Express-style options (locals); synchronous. */
    function renderFile(filePath, options = {}) {
        const makeInclude = (callerFile) => (name, data = {}) => {
            const full = resolveInclude(callerFile, name);
            return load(full)({ ...options, ...data, filename: full, include: makeInclude(full) });
        };
        Object.assign(options, { SITE_NAME, siteTitle, cfTime });
        options.filename = filePath;
        options.views = [viewsDir];
        options.include = makeInclude(filePath);
        return withHelpers(load(filePath)(options));
    }

    /** Which helpers one of our script files uses, itself or in a file it imports. */
    function usedBy(url, seen = new Set()) {
        if (seen.has(url)) return [];
        seen.add(url);
        if (!cache || !sources.has(url)) {
            const file = path.join(publicDir, url);
            const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
            const imports = [...text.matchAll(/^\s*import\b[^'"]*['"](\.{1,2}\/[\w./-]+\.js|\/js\/[\w./-]+\.js)['"]/gm)].map((m) => path.posix.resolve(path.posix.dirname(url), m[1]));
            sources.set(url, { helpers: HELPERS.filter((h) => h.inScript.test(text)), imports });
        }
        const own = sources.get(url);
        return [...own.helpers, ...own.imports.flatMap((u) => usedBy(u, seen))];
    }

    /** The page with the helpers it needs in its head. */
    function withHelpers(html) {
        const own = publicDir ? [...html.matchAll(/<script\b[^>]*\ssrc="(\/js\/[\w./-]+\.js)/g)].flatMap((m) => usedBy(m[1])) : [];
        const tags = HELPERS.filter((h) => !html.includes(h.url) && (h.inPage.test(html) || own.includes(h)))
            .map(({ url, after = '' }) => { const v = hashFor(url); return `<script src="${url}${v ? `?v=${v}` : ''}"></script>${after}\n`; }).join('');
        return tags ? html.replace(/<\/head>/i, () => `${tags}</head>`) : html;
    }

    /** app.engine('ejs', engine) */
    function engine(filePath, options, callback) {
        let html;
        try {
            html = renderFile(filePath, options);
        } catch (error) {
            return callback(error);
        }
        return callback(null, html);
    }

    /** Drop everything cached; the next render of each template recompiles it. */
    function reload() {
        const cleared = compiled.size;
        compiled.clear();
        resolved.clear();
        hashes.clear();
        sources.clear();
        ejs.clearCache();
        generation++;
        reloadedAt = Date.now();
        return { generation, cleared, reloadedAt };
    }

    function stats() {
        return { cache, compiled: compiled.size, generation, reloadedAt };
    }

    return { engine, renderFile, reload, stats, assetHash: hashFor };
}
