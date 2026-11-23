// tests/e2e-staging/staging-smoke.spec.mjs: browser smoke test of STAGING, run by scripts/deploy.sh after every
// staging deploy (scripts/ci/staging-e2e.sh; Playwright in its official container, so it works on any host OS).
//   - the main public pages load in Chromium: 2xx, no console error, no page error, no 5xx response
//   - each of them renders in Dark (default), Light and Sand: <html data-theme> is the theme and the page
//     background really changes between the three
//   - the dashboard pages answer a signed-out visitor with the sign-in redirect, never a 5xx
// Base URL: STAGING_URL (default https://staging.certifriedmultitool.com) with basic auth from STAGING_USER /
// STAGING_PASSWORD. Nothing here signs in or writes anything.
import { test, expect } from '@playwright/test';

const PUBLIC_PAGES = ['/', '/commands', '/status', '/legal', '/privacy', '/terms', '/docs', '/docs/guides', '/changelog', '/studio', '/privacy/viewer'];
const THEMED_PAGES = ['/', '/commands', '/docs', '/privacy'];
const SIGNED_OUT_DASHBOARD = ['/dashboard', '/manage', '/servers', '/settings', '/stream', '/stream/bot', '/studio/web', '/studio/web/live', '/studio/web/alerts', '/studio/web/layout', '/studio/web/panels'];
const THEMES = ['dark', 'light', 'sand'];
// Third parties a page may try to reach; staging's own origin is what is under test.
const EXTERNAL_NOISE = /(discord\.com|discordapp\.com|cloudflareinsights\.com|google|gstatic|twitch\.tv|youtube)/i;

function watch(page) {
    const problems = [];
    page.on('console', (m) => {
        if (m.type() !== 'error') return;
        const loc = m.location()?.url || '';
        if (EXTERNAL_NOISE.test(loc) || EXTERNAL_NOISE.test(m.text())) return;
        problems.push(`console error: ${m.text().slice(0, 300)}${loc ? ` (${loc})` : ''}`);
    });
    page.on('pageerror', (e) => problems.push(`page error: ${String(e.message || e).slice(0, 300)}`));
    page.on('response', (r) => { if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`); });
    return problems;
}

test.beforeEach(async ({ page }) => {
    // never leave staging: sign-in and invite redirects go to discord.com
    await page.route(/^https:\/\/(discord\.com|discordapp\.com)\//, (route) => route.abort());
});

for (const p of PUBLIC_PAGES) {
    test(`public page ${p} loads with no console error and no 5xx`, async ({ page }) => {
        const problems = watch(page);
        const res = await page.goto(p, { waitUntil: 'load' });
        expect(res, `${p} answered`).toBeTruthy();
        expect(res.status(), `${p} status`).toBeLessThan(400);
        await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
        expect(problems, `${p}:\n${problems.join('\n')}`).toEqual([]);
    });
}

for (const p of THEMED_PAGES) {
    test(`page ${p} renders in Dark, Light and Sand`, async ({ browser }) => {
        const backgrounds = {};
        for (const theme of THEMES) {
            const context = await browser.newContext();
            await context.addInitScript((t) => { try { localStorage.setItem('ui-theme', t); } catch {} }, theme);
            const page = await context.newPage();
            const problems = watch(page);
            const res = await page.goto(p, { waitUntil: 'load' });
            expect(res.status(), `${p} in ${theme}`).toBeLessThan(400);
            expect(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), `${p} data-theme`).toBe(theme);
            backgrounds[theme] = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
            expect(problems, `${p} in ${theme}:\n${problems.join('\n')}`).toEqual([]);
            await context.close();
        }
        expect(new Set(Object.values(backgrounds)).size, `${p}: three different page backgrounds ${JSON.stringify(backgrounds)}`).toBe(3);
    });
}

for (const p of SIGNED_OUT_DASHBOARD) {
    test(`signed-out ${p} redirects to sign-in, no 5xx`, async ({ request }) => {
        const res = await request.get(p, { maxRedirects: 0 });
        expect(res.status(), `${p} status`).toBeLessThan(500);
        expect([301, 302, 303, 307]).toContain(res.status());
        expect(res.headers().location || '', `${p} location`).toMatch(/\/auth\/discord/);
    });
}
