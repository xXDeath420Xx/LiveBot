import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, TextInputStyle } from 'discord.js';
import { fillIn, oldForm } from './fixtures/sent-form.js';

/* core/modal-form.js: the one way to build a pop-up form, and to read what came back. */
const { LIMITS, fieldFiles, fieldText, formProblems, modalForm, shortName } = await import('../core/modal-form.js');

const asSent = (form) => JSON.parse(JSON.stringify(form));   // what Discord gets
const build = (...fields) => asSent(modalForm('x', 'Title', fields)).components;
const problems = (...fields) => formProblems('x', 'Title', fields);
const label = (component, more = {}) => ({ type: 18, label: 'Name', ...more, component });

test('each kind of field, as Discord describes it', () => {
    assert.deepEqual(modalForm('x:1', 'Title', [{ id: 'a', label: 'Name' }]).toJSON(), { custom_id: 'x:1', title: 'Title', components: [label({ type: 4, custom_id: 'a', style: 1, required: true })] });
    assert.deepEqual(build({ id: 'a', label: 'Name', help: 'What it is for', type: 'paragraph', required: false, value: 'Hi', placeholder: 'e.g. this', min: 1, max: 20 }),
        [label({ type: 4, custom_id: 'a', style: 2, required: false, value: 'Hi', placeholder: 'e.g. this', min_length: 1, max_length: 20 }, { description: 'What it is for' })]);
    assert.equal(build({ id: 'a', label: 'Name', type: TextInputStyle.Paragraph })[0].component.style, 2, 'discord.js\'s own styles are understood');
    assert.deepEqual(build({ id: 'a', label: 'Name', type: 'select', placeholder: 'Choose', value: 'b', options: ['a', { label: 'B', value: 'b', description: 'The second', emoji: { name: '🎫' } }] }),
        [label({ type: 3, custom_id: 'a', required: true, min_values: 1, max_values: 1, placeholder: 'Choose', options: [{ label: 'a', value: 'a' }, { label: 'B', value: 'b', description: 'The second', emoji: { name: '🎫' }, default: true }] })]);
    assert.deepEqual(build({ id: 'a', label: 'Name', type: 'radio', value: 2, options: [{ label: 'One', value: 1 }, { label: 'Two', value: 2 }] }),
        [label({ type: 21, custom_id: 'a', required: true, options: [{ label: 'One', value: '1' }, { label: 'Two', value: '2', default: true }] })]);
    assert.deepEqual(build({ id: 'a', label: 'Name', type: 'check' }), [label({ type: 23, custom_id: 'a', default: false })]);
    assert.deepEqual(build({ id: 'a', label: 'Name', type: 'channel', required: false, channelTypes: [ChannelType.GuildText], value: '100000000000000001' }),
        [label({ type: 8, custom_id: 'a', required: false, min_values: 0, max_values: 1, channel_types: [0], default_values: [{ id: '100000000000000001', type: 'channel' }] })]);
    assert.deepEqual(build({ id: 'a', label: 'Name', type: 'user', max: 3 }, { id: 'b', label: 'Name', type: 'role', value: ['100000000000000001', '100000000000000002'], max: 2 }).map((c) => [c.component.type, c.component.max_values, c.component.default_values?.length]),
        [[5, 3, undefined], [6, 2, 2]]);
    assert.deepEqual(build({ id: 'a', label: 'Name', type: 'file', max: 10 }), [label({ type: 19, custom_id: 'a', required: true, min_values: 1, max_values: 10 })]);
    assert.deepEqual(build({ note: 'Read this first' }, null, false, { id: 'a', label: 'Name' }).map((c) => c.type), [10, 18], 'a note between the fields, and what is no field is left out');
});

test('what is too long is cut and what is too many is left out: the form opens, and formProblems says it', () => {
    const long = 'x'.repeat(5000), form = modalForm('x', long, [{ id: 'a', label: long, help: long, placeholder: long }]).toJSON();
    assert.deepEqual([form.title.length, form.components[0].label.length, form.components[0].description.length, form.components[0].component.placeholder.length], [45, 45, 100, 100]);
    assert.ok(form.title.endsWith('…'));
    assert.equal(formProblems('x', long, [{ id: 'a', label: long, help: long, placeholder: long }]).length, 4);
    const six = Array.from({ length: 6 }, (_, n) => ({ id: `f${n}`, label: `Field ${n}` }));
    assert.equal(build(...six).length, 5);
    assert.deepEqual(problems(...six), ['6 fields, 5 fit']);
    const many = Array.from({ length: 30 }, (_, n) => `Choice ${n}`);
    assert.equal(build({ id: 'a', label: 'Name', type: 'select', options: many })[0].component.options.length, 25);
    assert.equal(build({ id: 'a', label: 'Name', type: 'select', options: ['a', 'b'], max: 9 })[0].component.max_values, 2);
    assert.equal(build({ id: 'a', label: 'Name', type: 'file', max: 50 })[0].component.max_values, 10);
    assert.deepEqual(problems({ id: 'a', label: 'Name', help: 'Help', type: 'select', options: ['a', 'b'], value: 'b' }, { id: 'b', label: 'B', type: 'check' }), [], 'a form that fits has none');
    for (const [fields, what] of [
        [[], /no field/], [[{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }], /two fields have the id/], [[{ id: '', label: 'A' }], /the id ""/], [[{ id: 'a' }], /has no name/],
        [[{ id: 'a', label: 'A', type: 'texts' }], /no type "texts"/], [[{ id: 'a', label: 'A', min: 9, max: 3 }], /at least 9 characters, but at most 3/], [[{ id: 'a', label: 'A', max: 4001 }], /up to 4001 characters/],
        [[{ id: 'a', label: 'A', type: 'select', options: [{ label: 'x', value: 1 }, { label: 'y', value: 1 }] }], /two options have the value "1"/],
        [[{ id: 'a', label: 'A', type: 'select', options: [{ label: '', value: 1 }, 'b'] }], /option without a name/],
    ]) assert.match(problems(...fields).join('\n'), what);
    assert.match(formProblems('x'.repeat(101), 'T', [{ id: 'a', label: 'A' }]).join(), /custom id .* 1 to 100/);
});

test('a text that is filled in and does not fit: the help line says that a part is missing', () => {
    const [field] = build({ id: 'a', label: 'Name', help: 'Markdown works', type: 'paragraph', value: 'x'.repeat(4096), max: 4000 });
    assert.equal(field.component.value.length, 4000);
    assert.equal(field.description, 'Only the first 4000 of 4096 characters fit in here.');
    assert.equal(build({ id: 'a', label: 'Name', help: 'Markdown works', value: 'x'.repeat(4000), max: 4000 })[0].description, 'Markdown works');
});

test('a list is shown as the kind that takes it: too many for one in view as a dropdown, none at all as text', () => {
    const list = (type, n) => build({ id: 'a', label: 'Name', type, options: Array.from({ length: n }, (_, i) => `${i}`) })[0].component.type;
    assert.deepEqual([list('radio', 2), list('radio', 10), list('radio', 1), list('radio', 11), list('select', 1), list('select', 0), list('radio', 0)], [21, 21, 3, 3, 3, 4, 4]);
    const [option] = build({ id: 'a', label: 'Name', type: 'select', options: [{ label: 'yes, I can provide detailed descriptions and logs if requested', value: 'o0' }] })[0].component.options;
    assert.deepEqual(option, { label: 'yes, I can provide detailed descriptions and', value: 'o0', description: 'yes, I can provide detailed descriptions and logs if requested' }, 'a long choice: a short name, and the whole of it below');
    assert.deepEqual([shortName('Short'), shortName('x'.repeat(60)).length, shortName('One two three four, five six seven eight - nine ten eleven')], ['Short', LIMITS.label, 'One two three four, five six seven eight']);
});

const cdn = 'https://cdn.discordapp.com/ephemeral-attachments/1/2/a.png';
const EVERY = modalForm('x', 'T', [
    { id: 'text', label: 'A' }, { id: 'one', label: 'B', type: 'radio', options: ['low', 'high'], required: false }, { id: 'some', label: 'C', type: 'select', options: ['a', 'b', 'c'], max: 3, required: false },
    { id: 'tick', label: 'D', type: 'check' }, { id: 'files', label: 'E', type: 'file', max: 2, required: false },
]);

// discord.js gives every field with values a set of attachments as soon as the form has an upload, so the kind decides and not what is there
test('what comes back, as text: the same call for every kind of field', () => {
    const all = fillIn(EVERY, { text: ' Hello ', one: 'high', some: ['a', 'c'], tick: true, files: [{ name: 'a.png', size: 5, url: cdn }] });
    assert.deepEqual(['text', 'one', 'some', 'tick', 'files'].map((id) => fieldText(all, id)), [' Hello ', 'high', 'a, c', 'yes', cdn]);
    assert.deepEqual(fieldFiles(all, 'files'), [{ name: 'a.png', size: 5, url: cdn }]);
    const least = fillIn(EVERY, { text: 'x' });
    assert.deepEqual(['one', 'some', 'tick', 'files', 'not there'].map((id) => fieldText(least, id)), ['', '', '', '', '']);
    assert.deepEqual([fieldFiles(least, 'files'), fieldFiles(least, 'not there')], [[], []]);
    const picker = modalForm('x', 'T', [{ id: 'who', label: 'Who', type: 'user' }]);
    assert.equal(fieldText(fillIn(picker, { who: '300000000000000001' }), 'who'), '300000000000000001');
});

test('a form of the old kind, open while the bot restarted, is read the same way', () => {
    const old = oldForm('x', { text: 'Hello', one: 'high', tick: 'yes', empty: '' });
    assert.deepEqual(['text', 'one', 'tick', 'empty', 'files'].map((id) => fieldText(old, id)), ['Hello', 'high', 'yes', '', '']);
    assert.deepEqual(fieldFiles(old, 'one'), [], 'a link that was typed is no upload');
});
