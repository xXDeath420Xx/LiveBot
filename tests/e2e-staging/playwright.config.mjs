// tests/e2e-staging/playwright.config.mjs: the staging browser smoke (see staging-smoke.spec.mjs).
import { defineConfig } from '@playwright/test';

const auth = process.env.STAGING_USER && process.env.STAGING_PASSWORD
    ? { username: process.env.STAGING_USER, password: process.env.STAGING_PASSWORD } : undefined;

export default defineConfig({
    testDir: '.',
    testMatch: /staging-smoke\.spec\.mjs$/,
    outputDir: process.env.PW_OUTPUT_DIR || '/tmp/cf-staging-e2e',
    timeout: 60_000,
    retries: 1, // one retry for a Cloudflare edge hiccup; a real failure fails twice
    workers: 2,
    reporter: [['list']],
    use: {
        baseURL: process.env.STAGING_URL || 'https://staging.certifriedmultitool.com',
        httpCredentials: auth,
        ignoreHTTPSErrors: !!process.env.STAGING_IGNORE_TLS, // only for the loopback origin (Cloudflare origin cert)
        userAgent: 'CertiFried-staging-smoke/1.0 (Playwright)',
        trace: 'off',
    },
    projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
