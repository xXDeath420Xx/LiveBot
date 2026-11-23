/*
 * Privacy (2026-11-22): the bot's own log files (winston, pm2, Loki) never carry message text. /privacy delete and a
 * server's retention cannot reach those copies, so deletes, edits, moderation, the word filter, AI moderation and the
 * secret scanner log lengths, ids and types only (the text itself lives in message_logs, which they do reach).
 * DB-free: scans every logger call in the bot's source.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIRS = ['core', 'events', 'handlers', 'interactions', 'services', 'commands', 'jobs', 'utils', 'dashboard/routes'];
const CALL = /\blogger\.(info|warn|error|debug)\(/g;
// A metadata key or interpolation that carries message text.
const TEXT_KEY = /[{,]\s*(content|contentPreview|oldContent|newContent|messageText|message_text|chatText|loggedContent)\s*[:,}]/;
const TEXT_INTERP = /\$\{[^}]*(\.content\b|\bloggedContent\b|\bloggedOld\b|\bloggedNew\b|\bmessageText\b|\bpayload\.slice)[^}]*\}/;

function calls(file) {
    const src = fs.readFileSync(file, 'utf8');
    const out = [];
    for (const m of src.matchAll(CALL)) {
        let i = m.index + m[0].length;
        let depth = 1;
        while (i < src.length && depth > 0 && i - m.index < 2000) {
            const c = src[i];
            if (c === '(' || c === '{' || c === '[') depth++;
            else if (c === ')' || c === '}' || c === ']') depth--;
            i++;
        }
        out.push({ line: src.slice(0, m.index).split('\n').length, text: src.slice(m.index, i) });
    }
    return out;
}

function walk(dir, files = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (!['node_modules', 'public', 'test', 'tests'].includes(e.name)) walk(p, files); } else if (/\.(js|mjs)$/.test(e.name)) files.push(p);
    }
    return files;
}

test('no logger call in the bot carries message text', () => {
    const bad = [];
    for (const d of DIRS) {
        const dir = path.join(root, d);
        if (!fs.existsSync(dir)) continue;
        for (const f of walk(dir)) {
            for (const c of calls(f)) {
                if (TEXT_KEY.test(c.text) || TEXT_INTERP.test(c.text)) bad.push(`${path.relative(root, f)}:${c.line}`);
            }
        }
    }
    assert.deepEqual(bad, [], 'log lengths and ids, never the text');
});

test('the delete and edit log lines are metadata only', () => {
    const src = fs.readFileSync(path.join(root, 'core/log-manager.js'), 'utf8');
    const del = src.slice(src.indexOf('Message deleted in'), src.indexOf("category: 'messageDelete'", src.indexOf('Message deleted in')));
    assert.match(del, /contentLength/);
    assert.doesNotMatch(del, /authorTag|loggedContent|content:/);
    const edit = src.slice(src.indexOf('Message edited in'), src.indexOf("category: 'messageUpdate'"));
    assert.match(edit, /oldLength/);
    assert.doesNotMatch(edit, /author\.tag|oldContent:|newContent:/);
});

test('the scanner catches the old shapes', () => {
    assert.ok(TEXT_KEY.test('{ guildId, content: loggedContent }'));
    assert.ok(TEXT_KEY.test('{ guildId, contentPreview: message.content.slice(0, 120) }'));
    assert.ok(TEXT_INTERP.test('`deleted: ${String(loggedContent).slice(0, 500)}`'));
    assert.ok(!TEXT_KEY.test('{ guildId, contentLength: 5, contentType: "x" }'));
});
