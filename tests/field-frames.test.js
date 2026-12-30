import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contrast, buildCustomTheme, renderCustomThemeCss } from '../core/custom-theme.js';
import { THEMES } from '../core/user-preferences.js';

/*
 * One can see where a field begins (WCAG 1.4.11): the frame token of the shared style is at least 3:1 against every surface
 * of every theme, fields use it whatever border name their page has, and Sand's green and orange are readable as text.
 */
const css = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/public/css/cf-ui.css'), 'utf8');
const colours = (body) => Object.fromEntries([...body.matchAll(/(--cf-[\w-]+):\s*(#[0-9a-f]{6})/g)].map((m) => [m[1], m[2]]));
const dark = colours(css.match(/:root:where\(:not[^{]*\{([\s\S]*?)\n\}/)[1]);
const light = colours(css.match(/:root\[data-theme="light"\],\n:root\[data-theme="sand"\] \{([\s\S]*?)\n\}/)[1]);
const theme = (name) => {
    const t = { ...(name === 'light' || name === 'sand' ? light : dark) };
    for (const m of css.matchAll(new RegExp(`:root\\[data-theme="${name}"\\] \\{([^}]*)\\}`, 'g'))) Object.assign(t, colours(m[1]));
    return t;
};
const mix = (a, b, p) => '#' + [1, 3, 5].map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * p + parseInt(b.slice(i, i + 2), 16) * (1 - p)).toString(16).padStart(2, '0')).join('');
const SURFACES = ['--cf-bg', '--cf-surface', '--cf-surface-2', '--cf-inset'];
const named = THEMES.map((t) => t.value).filter((v) => !['auto', 'custom'].includes(v));

test('the frame of a field is at least 3:1 on every surface of every theme', () => {
    const share = Number(css.match(/--cf-field-line: color-mix\(in srgb, var\(--cf-text-3\) (\d+)%, var\(--cf-bg\)\)/)[1]) / 100;
    for (const name of named) {
        const t = theme(name);
        const line = name === 'contrast' ? t['--cf-border-strong'] : mix(t['--cf-text-3'], t['--cf-bg'], share);
        for (const s of SURFACES) assert.ok(contrast(line, t[s]) >= 3, `${name}: ${line} on ${s} ${t[s]} is ${contrast(line, t[s]).toFixed(2)}`);
    }
});

test('a Custom theme gets a frame of its own that is 3:1 too', () => {
    for (const base of [{ bg: '#101014', text: '#eeeeee' }, { bg: '#fdf6e3', text: '#222222' }, { bg: '#1c3a2a', text: '#ffffff', surface: '#28503a' }, { bg: '#ffffff', text: '#000000', surface: '#e8e8f8' }]) {
        const { tokens } = buildCustomTheme(base);
        for (const s of SURFACES) assert.ok(contrast(tokens['--cf-field-line'], tokens[s]) >= 3, `${base.bg}: ${s}`);
        assert.ok(renderCustomThemeCss(base).includes(`--cf-field-line: ${tokens['--cf-field-line']};`), 'it reaches the page');
    }
});

test('fields take the frame under every border name a page may use', () => {
    const rule = css.match(/:where\(input, select, textarea\) \{([^}]*)\}/)[1];
    for (const name of ['--cf-border', '--cf-border-strong', '--border', '--border-color', '--border-strong', '--panel-border', '--line', '--dd-border-control', '--bs-border-color']) {
        assert.ok(rule.includes(`${name}: var(--cf-field-line);`), name);
    }
});

test('green and orange text is readable on Sand', () => {
    const t = theme('sand');
    for (const c of ['--cf-success', '--cf-warning']) for (const s of [...SURFACES, '--cf-surface-3']) assert.ok(contrast(t[c], t[s]) >= 4.5, `${c} on ${s} is ${contrast(t[c], t[s]).toFixed(2)}`);
});
