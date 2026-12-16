'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const COMMANDS = require('../src/main/pc-commands.json');
const { PC_LABELS, pcLabel, pcActivity } = require('../src/main/pc-labels');

test('every PC action has a plain label', () => {
    for (const a of COMMANDS.actions) {
        assert.equal(typeof PC_LABELS[a.id], 'string', a.id);
        assert.ok(PC_LABELS[a.id].length > 3 && PC_LABELS[a.id].length < 40, a.id);
        assert.doesNotMatch(PC_LABELS[a.id], /[{}.]/, `${a.id}: words, not an id or a pattern`);
        assert.equal(pcLabel(a.id), PC_LABELS[a.id]);
    }
    for (const id of Object.keys(PC_LABELS)) assert.ok(COMMANDS.actions.some((a) => a.id === id), `${id} is a real action`);
    assert.equal(PC_LABELS['window.minimise'], 'minimise a window');
    assert.equal(PC_LABELS['window.focus'], 'switch to a window');
    assert.equal(pcLabel('studio.show'), 'show CertiFried Studio');
    assert.equal(pcLabel('nope'), 'a PC command');
    assert.equal(pcLabel(undefined), 'a PC command');
    assert.equal(pcLabel('__proto__'), 'a PC command');
});

test('one activity line per finished PC action: the action and the result code only', () => {
    const secret = { heard: 'Computer, close Secret Plan.docx - Word', error: 'C:\\Users\\me\\Documents\\Secret Plan.docx is in use', targets: { window: '123' } };
    assert.deepEqual(pcActivity({ outcome: 'pc-done', action: 'window.minimise', result: 'ok', ...secret }),
        { kind: 'action', title: 'Voice: minimise a window', detail: 'done', ok: true });
    assert.deepEqual(pcActivity({ outcome: 'pc-refused', action: 'file.move', result: 'busy', ...secret }),
        { kind: 'action', title: 'Voice: move files', detail: 'refused: busy', ok: false });
    assert.deepEqual(pcActivity({ outcome: 'pc-confirm', action: 'app.close', safety: 'confirm', ...secret }),
        { kind: 'action', title: 'Voice: close an app', detail: 'waiting for confirm', ok: true });
    // no action (several programs fit, or it fit no pattern)
    assert.deepEqual(pcActivity({ outcome: 'pc-refused', result: 'ambiguous', ...secret }),
        { kind: 'action', title: 'Voice: a PC command', detail: 'refused: ambiguous', ok: false });
    // a code that is not a plain code word is not shown (it could be text)
    assert.equal(pcActivity({ outcome: 'pc-refused', action: 'file.copy', result: 'C:\\x\\y.mp4' }).detail, 'refused');
    for (const o of ['pc-lead', 'pc-held', 'pc-cancelled', 'noise', 'private', 'fired', 'below', undefined]) assert.equal(pcActivity({ outcome: o, ...secret }), null, String(o));
    for (const line of [pcActivity({ outcome: 'pc-done', action: 'app.close', ...secret }), pcActivity({ outcome: 'pc-refused', action: 'file.openIn', result: 'not_allowed', ...secret })]) {
        const text = JSON.stringify(line);
        for (const leak of ['Secret', 'docx', 'Word', 'Users', '123']) assert.ok(!text.includes(leak), `${leak} in ${text}`);
    }
});
