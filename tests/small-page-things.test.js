/*
 * Small things seen while using the live site (29 December 2026): the list of forms went on saying "0 questions", a long name in the menu
 * ran into its dot, and Pause pushed the buttons beside it aside when it became Resume.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openPage } from './fixtures/page-dom.js';

const read = (f) => fs.readFileSync(path.join(import.meta.dirname, '..', f), 'utf8');

test('forms: the list counts the questions as they are now', async () => {
    let questions = [];
    const form = { form_id: 7, form_name: 'Staff application', question_count: 0 };
    const p = await openPage('forms', {
        locals: { guild: { id: '100000000000000001', name: 'Maple Hollow' }, forms: [form, { form_id: 8, form_name: 'Survey', question_count: 3 }], channels: [], roles: [], ticketPanels: [] },
        answer: async (method, url) => (/\/forms\/7\/questions$/.test(url) ? { status: 200, body: { form, questions } } : { status: 200, body: { types: {}, templates: [], submissions: [], panels: [], posted: [] } }),
    });
    const counts = () => p.all('.fx-list-item').map((n) => n.querySelector('.fx-dot').textContent);
    const open = () => p.click(p.all('.fx-list-item')[0]);
    assert.deepEqual(counts(), ['0 questions', '3 questions']);
    questions = [{ question_id: 1, question_text: 'How old are you?', question_type: 'short_text' }];
    await open();
    assert.deepEqual(counts(), ['1 question', '3 questions']);
    assert.equal(p.all('.fx-list-item')[0].querySelector('.fx-dot').classList.contains('is-warn'), false);
    questions = [];
    await open();
    assert.equal(counts()[0], '0 questions');
});

test('menu: the space for the dot wins over the padding every style gives an entry', () => {
    const css = read('dashboard/public/css/cf-manage.css');
    const weight = (selector) => (selector.match(/\.[\w-]+|\[[^\]]+\]|:root/g) || []).length;
    const rules = [...css.matchAll(/^\s*([^{}\n]*\.cf-sidenav-items a[^{}\n]*)\{([^}]*)\}/gm)];
    const dot = rules.find(([, , body]) => /padding-right/.test(body));
    for (const [, selector, body] of rules) if (/padding:/.test(body)) for (const s of selector.split(',')) assert.ok(weight(dot[1]) > weight(s), `${dot[1].trim()} over ${s.trim()}`);
});

test('web player: Pause has the width of Resume', () => {
    assert.match(read('dashboard/views/music-player.ejs'), /data-act="pause" data-longer="Resume">Pause</);
    assert.match(read('dashboard/public/css/music-player.css'), /\.btn\[data-longer\]::after \{ content: attr\(data-longer\)/);
});
