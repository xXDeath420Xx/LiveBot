// scripts/renovate/small-packages.cjs: which packages of the bot and the dashboard may take their small updates by themselves
// (docs/dependencies.md). Every package of package.json and dashboard/package.json is in exactly one of the two lists; a new one that
// is in neither fails tests/small-updates.test.js, so somebody decides about it.

// A mistake in one of these spoils one small thing, is seen, and is undone by the next release.
const SMALL = [
    '@vitalets/google-translate-api', '@zuzak/owo', 'an-array-of-english-words', 'chalk', 'chrono-node', 'fast-xml-parser', 'html-entities',
    'humanize-duration', 'jsqr', 'ms', 'nodemon', 'pdf-lib', 'winston-daily-rotate-file',
];

// Always a request that somebody reads: the bot's heart, the voice, money, sign-in, secrets, the database, what every page or every
// request goes through, programs in the package (native code, browsers, models), and what we know to break (esbuild).
const ASK = [
    'discord.js', 'discord-player', 'discord-voip', '@snazzah/davey', 'play-dl',
    'mysql2', 'better-sqlite3', 'ioredis',
    'express', 'express-session', 'express-rate-limit', 'body-parser', 'cookie-parser', 'compression', 'cors', 'helmet', 'multer', 'passport', 'passport-discord',
    'jsonwebtoken', 'dotenv', 'ws', 'socket.io', 'axios', 'ejs', 'winston', 'async-mutex', '@sentry/node', 'moment-timezone', 'cron',
    '@anthropic-ai/sdk', '@google/generative-ai', '@huggingface/transformers', 'onnxruntime-node', 'kokoro-js', 'tesseract.js',
    'canvas', 'sharp', 'pdf-parse', 'pdfjs-dist', 'playwright', 'playwright-core', '@playwright/test', 'puppeteer', 'puppeteer-extra', 'puppeteer-extra-plugin-stealth',
    'cycletls', 'rettiwt-api', 'tiktok-live-connector', 'tmi.js',
    'esbuild', 'linkedom', 'autoprefixer', 'postcss', 'tailwindcss',
];

// Not even as a package that a small one brings along.
const HEART = [
    ...ASK, /^@discordjs\//, /^@discord-player\//, /^@snazzah\//, /^@img\//, /^@esbuild\//, /^@puppeteer\//, /^passport/, /^(engine|socket)\.io/, 'discord-api-types', 'sql-escaper', 'undici', 'prism-media',
    'libsodium-wrappers', 'opusscript', 'iconv-lite', 'follow-redirects', 'proxy-addr', 'cookie', 'cookie-signature', 'jws', 'jwa', 'oauth',
];
const isHeart = (name) => HEART.some((h) => (typeof h === 'string' ? h === name : h.test(name)));

module.exports = { SMALL, ASK, isHeart, FILES: ['package.json', 'package-lock.json', 'dashboard/package.json', 'dashboard/package-lock.json'], MIN_AGE_DAYS: 14 };
