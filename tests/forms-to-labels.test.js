import test from 'node:test';
import assert from 'node:assert/strict';
import { convert, readAsText, replaceAll } from '../scripts/forms-to-labels.mjs';

/* scripts/forms-to-labels.mjs, which moves forms of the old kind over to modalForm(): what it writes, and what it leaves alone. */
const FILE = 'interactions/buttons/example.js';
const move = (code, better = {}) => convert(code, FILE, { better });

const OLD = `import { ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder, EmbedBuilder } from 'discord.js';
import logger from '../../utils/logger.js';

export async function open(interaction) {
    // Ask why
    const modal = new ModalBuilder()
        .setCustomId(\`why_\${interaction.id}\`)
        .setTitle('Why?');

    const name = new TextInputBuilder().setCustomId('name').setLabel('Name').setStyle(TextInputStyle.Short).setRequired(true);

    const reason = new TextInputBuilder()
        .setCustomId('reason')
        .setLabel('Your reason')
        .setStyle(TextInputStyle.Paragraph)
        .setPlaceholder("It's broken")
        .setRequired(false)
        .setMaxLength(500);
    if (interaction.old) reason.setValue(interaction.old);

    modal.addComponents(new ActionRowBuilder().addComponents(name), new ActionRowBuilder().addComponents(reason));
    await interaction.showModal(modal);
    return new EmbedBuilder();
}
`;
const NEW = `import { EmbedBuilder } from 'discord.js';
import logger from '../../utils/logger.js';
import { modalForm } from '../../core/modal-form.js';

export async function open(interaction) {
    // Ask why
    const modal = modalForm(\`why_\${interaction.id}\`, 'Why?', [
        { id: 'name', label: 'Name' },
        { id: 'reason', label: 'Your reason', type: 'paragraph', required: false, value: interaction.old, placeholder: "It's broken", max: 500 },
    ]);
    await interaction.showModal(modal);
    return new EmbedBuilder();
}
`;

test('a form with builders becomes one list of fields, with the imports it needs, and is left alone after that', () => {
    const { code, done, undone } = move(OLD);
    assert.equal(code, NEW);
    assert.deepEqual([done, undone], [[`${FILE}:6  why_`], []]);
    assert.deepEqual(move(NEW), { code: NEW, done: [], undone: [], changed: [] });
    assert.equal(move(OLD.replaceAll('\n', '\r\n')).code, NEW.replaceAll('\n', '\r\n'), 'the line endings of a file stay');
});

test('the other ways it was done: everything in one expression, a bare object, rows under a condition, one field for each entry, a function for a row', () => {
    const body = (code) => move(`import { ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';\n${code}`).code.split('\n').slice(1).join('\n');
    assert.equal(body(`const ask = (i) => i.showModal(new ModalBuilder().setCustomId('a').setTitle('A').addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('b').setLabel('B').setStyle(TextInputStyle.Short).setMinLength(1))));`),
    "const ask = (i) => i.showModal(modalForm('a', 'A', [{ id: 'b', label: 'B', min: 1 }]));");
    assert.equal(body(`const ask = (i) => i.showModal({
    title: 'A', custom_id: \`a:\${i.id}\`,
    components: [
        { type: 1, components: [{ type: 4, custom_id: 'b', label: 'B', style: 2, required: true, max_length: 9 }] },
        ...(i.more ? [{ type: 1, components: [{ type: 4, custom_id: 'c', label: 'C', style: 1, required: false }] }] : []),
    ],
});`), `const ask = (i) => i.showModal(modalForm(\`a:\${i.id}\`, 'A', [
    { id: 'b', label: 'B', type: 'paragraph', max: 9 },
    i.more && { id: 'c', label: 'C', required: false },
]));`);
    assert.equal(body(`function ask(i) {
    const rows = [new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('b').setLabel('B').setStyle(TextInputStyle.Short))];
    if (i.more) {
        rows.push(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('c').setLabel('C').setStyle(TextInputStyle.Short)));
    }
    return i.showModal(new ModalBuilder().setCustomId('a').setTitle('A').addComponents(...rows));
}`), `function ask(i) {
    return i.showModal(modalForm('a', 'A', [
        { id: 'b', label: 'B' },
        i.more && { id: 'c', label: 'C' },
    ]));
}`);
    assert.equal(body(`function ask(i, cards) {
    const modal = new ModalBuilder().setCustomId('a').setTitle('A');
    cards.forEach((n) => {
        modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId(\`b\${n}\`).setLabel(\`Card \${n}\`).setStyle(TextInputStyle.Short)));
    });
    return i.showModal(modal);
}`), `function ask(i, cards) {
    const modal = modalForm('a', 'A',
        cards.map((n) => ({ id: \`b\${n}\`, label: \`Card \${n}\` })));
    return i.showModal(modal);
}`);
    assert.equal(body(`const field = (id, label, style, { max }) => new ActionRowBuilder().addComponents(
    new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setMaxLength(max));
const ask = (i) => i.showModal(new ModalBuilder().setCustomId('a').setTitle('A').addComponents(field('b', 'B', TextInputStyle.Paragraph, { max: 9 })));`)
        .replace(/^import .*\n/, ''), `const field = (id, label, style, { max }) => ({ id, label, type: style, max });
const ask = (i) => i.showModal(modalForm('a', 'A', [field('b', 'B', TextInputStyle.Paragraph, { max: 9 })]));`);
});

test('a field that is a list from now on is read with fieldText, wherever that happens', () => {
    const { code, changed } = move(OLD, { why_: { reason: { type: 'select', options: ['Broken', 'It\'s old'], placeholder: null, max: null, value: null, help: 'Pick one' } } });
    assert.match(code, /\{ id: 'reason', label: 'Your reason', help: 'Pick one', type: 'select', options: \['Broken', 'It\\'s old'\], required: false \}/);
    assert.deepEqual(changed, ['reason']);
    const reader = "import pool from '../../utils/db.js';\n\nconst read = (i) => i.fields.getTextInputValue('reason') + i.fields.getTextInputValue('name');\n";
    assert.deepEqual(readAsText(reader, 'interactions/modals/example.js', new Set(changed)),
        { code: "import pool from '../../utils/db.js';\nimport { fieldText } from '../../core/modal-form.js';\n\nconst read = (i) => fieldText(i, 'reason') + i.fields.getTextInputValue('name');\n", n: 1 });
});

test('what it does not understand is named with its line, and the file stays as it was', () => {
    for (const [code, what] of [
        ["const m = new ModalBuilder().setCustomId('a').setTitle('A');\nm.addComponents(rowOf(1));\nm.addComponents(rowOf(2));", /example\.js:2 {2}2 places that add fields/],
        ["const m = new ModalBuilder().setCustomId('a').setTitle('A');\nlog(m);\nm.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('b').setLabel('B')));", /example\.js:2 {2}m is used in line 3 as well/],
        ["i.showModal({ title: 'A', custom_id: 'a', components: [{ type: 18, label: 'B', component: { type: 3 } }] });", /example\.js:2 {2}a row that is not one text box/],
    ]) {
        const old = `import { ActionRowBuilder, ModalBuilder, TextInputBuilder } from 'discord.js';\n${code}\n`, r = move(old);
        assert.deepEqual([r.code, r.done], [old, []]);
        assert.match(r.undone.join('\n'), what);
        assert.equal(move(`${old}${OLD.slice(OLD.indexOf('export'))}`).done.length, 0, 'also when there is one it could move');
    }
});

test('the single replacements of a file: all of them or none, whatever its line endings, and never twice', () => {
    const changes = [['const a = 1;\nconst b = 2;', 'const ab = 3;'], ['use(', 'await use(']];
    const once = replaceAll('const a = 1;\r\nconst b = 2;\r\nuse(ab);\r\n', changes);
    assert.deepEqual(once, { code: 'const ab = 3;\r\nawait use(ab);\r\n', n: 2, missing: null });
    assert.deepEqual(replaceAll(once.code, changes), { code: once.code, n: 0, missing: null });
    assert.deepEqual(replaceAll('const a = 1;\nconst b = 2;\n', changes), { code: 'const a = 1;\nconst b = 2;\n', n: 0, missing: 'use(' });
    assert.equal(replaceAll('use(1); use(2);', [changes[1]]).missing, 'use(', 'twice is not once');
});
