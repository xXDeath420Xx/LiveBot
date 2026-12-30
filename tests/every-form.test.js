import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { LONG, botFiles, buildEveryWay, codeOf, formsIn, moduleAt, walk } from './fixtures/forms-in-code.js';

/*
 * Every pop-up form of the bot. Discord refuses a form that breaks one of its rules as a whole: nothing opens, and the person reads that
 * the interaction failed. So each form is found in the code and built in every way it can come out (fixtures/forms-in-code.js), once with
 * short values from outside, where nothing of it may have to be cut, and once with values that are far too long and far too many.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { formProblems, modalForm } = await import('../core/modal-form.js');
const { default: pool } = await import('../utils/db.js');
const { TYPE_KEYS, buildFormModal } = await import('../core/form-questions.js');
const { buildTextModal } = await import('../core/form-flow.js');
test.after(() => pool.end().catch(() => {}));

const FILES = botFiles();

/** What a server writes itself comes out of the database, so these are built by the real functions, with a question of every kind. */
const questions = (text, choices) => TYPE_KEYS.map((question_type, n) => ({
    question_id: n + 1, question_type, question_text: text, field_label: n % 2 ? text : null, placeholder: text, is_required: n % 3 ? 1 : 0,
    question_options: JSON.stringify(Array.from({ length: choices }, (_, i) => `${i + 1} ${text}`)),
}));
const EXAMPLES = {
    'core/form-questions.js': (text, choices) => [0, 5].map((from) => buildFormModal(questions(text, choices).slice(from, from + 5), 'ticket_form_submit_8_3', text)),
    'core/form-flow.js': (text, choices) => questions(text, choices).flatMap((q) => [true, false].map((files) => buildTextModal({ session_id: 5, step: 2 }, q, { files }))),
};

/** Why Discord would refuse this form, by its documentation (docs.discord.com/developers/components/reference, read on 29 December 2026). */
function refusals(form) {
    const out = [], ids = [];
    const text = (what, v, from, to, optional = true) => {
        if (v === undefined && optional) return;
        if (typeof v !== 'string' || v.length < from || v.length > to) out.push(`${what}: ${v?.length ?? typeof v} characters, ${from} to ${to} are allowed`);
    };
    const between = (what, v, from, to) => { if (v !== undefined && !(Number.isInteger(v) && v >= from && v <= to)) out.push(`${what} is ${v}, ${from} to ${to} is allowed`); };
    text('the custom id', form.custom_id, 1, 100, false);
    text('the title', form.title, 1, 45, false);
    between('the number of fields', form.components?.length ?? 0, 1, 5);
    for (const part of form.components ?? []) {
        if (part.type === 10) { text('a note', part.content, 1, 4000, false); continue; }
        if (part.type !== 18) { out.push(`a field is not in a label (type ${part.type})`); continue; }
        const f = part.component, at = `"${f?.custom_id}"`;
        text(`the name of ${at}`, part.label, 1, 45, false);
        text(`the help line of ${at}`, part.description, 1, 100);
        text(`the id ${at}`, f.custom_id, 1, 100, false);
        ids.push(f.custom_id);
        const list = f.options ?? [], chosen = list.filter((o) => o.default).length + (f.default_values?.length ?? 0);
        for (const o of list) {
            text(`an option of ${at}`, o.label, 1, 100, false);
            text(`the value of an option of ${at}`, o.value, 1, 100, false);
            text(`the second line of an option of ${at}`, o.description, 1, 100);
        }
        if (new Set(list.map((o) => o.value)).size !== list.length) out.push(`two options of ${at} have the same value`);
        if (f.type === 4) {
            if ('label' in f) out.push(`${at} has a name of its own besides the label`);
            between(`the style of ${at}`, f.style, 1, 2);
            between(`the fewest characters of ${at}`, f.min_length, 0, Math.min(f.max_length ?? 4000, 4000));
            between(`the most characters of ${at}`, f.max_length, 1, 4000);
            text(`the placeholder of ${at}`, f.placeholder, 0, 100);
            text(`what ${at} is filled in with`, f.value, 0, f.max_length ?? 4000);
        } else if ([3, 5, 6, 7, 8].includes(f.type)) {
            if (f.type === 3) between(`the number of options of ${at}`, list.length, 1, 25);
            text(`the placeholder of ${at}`, f.placeholder, 0, 150);
            between(`the fewest choices of ${at}`, f.min_values, f.required === false ? 0 : 1, 25);
            between(`the most choices of ${at}`, f.max_values, Math.max(1, f.min_values ?? 1), f.type === 3 ? list.length : 25);
            between(`what is chosen in ${at} at first`, chosen, 0, f.max_values ?? 1);
        } else if (f.type === 19) {
            between(`the fewest files of ${at}`, f.min_values, f.required === false ? 0 : 1, 10);
            between(`the most files of ${at}`, f.max_values, 1, 10);
        } else if (f.type === 21) {
            between(`the number of options of ${at}`, list.length, 2, 10);
            between(`what is chosen in ${at} at first`, chosen, 0, 1);
        } else if (f.type === 23) { if ('required' in f) out.push(`${at} is a box to tick and cannot be required`); } else out.push(`${at} has a type Discord does not know in a form (${f.type})`);
    }
    if (new Set(ids).size !== ids.length) out.push(`two fields have the same id: ${ids}`);
    return out;
}

/** What is wrong with the forms of these files. */
function check(forms) {
    const wrong = new Set();
    for (const form of forms) {
        const at = `${form.file}:${form.line}`;
        for (const long of [false, true]) {
            const how = long ? ', with long names in it' : '';
            let built;
            try { built = buildEveryWay(form, { long }); } catch (err) { wrong.add(`${at}: cannot be built from the code alone (${err.message}). Give this test an example of it`); break; }
            const filled = built.filter(([, , fields]) => [...fields].some(Boolean));   // without a field the code above it has stopped already
            if (!filled.length) wrong.add(`${at}: it has no field`);
            for (const args of filled) {
                if (!long) for (const p of formProblems(...args)) wrong.add(`${at}: ${p}`);
                for (const r of refusals(modalForm(...args).toJSON())) wrong.add(`${at}: ${r}${how}`);
            }
        }
    }
    return [...wrong];
}

const FORMS = formsIn(FILES);

test('every form opens: Discord takes each one in every way it can come out, and nothing of it has to be cut', () => {
    assert.ok(FORMS.length > 50, `the search found ${FORMS.length} forms`);
    assert.deepEqual(check(FORMS.filter((f) => !EXAMPLES[f.file])), []);
});

test('the forms servers write themselves open too, with a question of every kind', () => {
    for (const [file, build] of Object.entries(EXAMPLES)) {
        assert.equal(FORMS.filter((f) => f.file === file).length, 1, `${file} has one form; an example has to cover each`);
        for (const [text, choices] of [['Which one?', 3], ['Which one?', 0], ['Which one?', 1], [LONG, 40]]) {
            for (const modal of build(text, choices)) {
                const form = modal.toJSON();
                assert.deepEqual(refusals(form), [], `${file} with ${choices} choices`);
                if (text !== LONG) assert.ok(!JSON.stringify(form).includes('…'), 'nothing had to be cut');
            }
        }
    }
});

const PARTS = new Set(['ModalBuilder', 'LabelBuilder', 'TextInputBuilder', 'FileUploadBuilder', 'RadioGroupBuilder', 'CheckboxBuilder', 'CheckboxGroupBuilder']);
/** Where a file builds a form past core/modal-form.js: with the builders, or as a bare object. */
function pastTheHelper(file) {
    if (file === 'core/modal-form.js' || !/ModalBuilder|LabelBuilder|TextInputBuilder|FileUploadBuilder|RadioGroupBuilder|Checkbox(Group)?Builder|custom_?[iI]d/.test(codeOf(file))) return [];
    const lines = new Set();
    walk(moduleAt(file).ast, (n) => {
        if (n.type === 'Identifier' && PARTS.has(n.name)) lines.add(n.loc.start.line);
        const keys = n.type === 'ObjectExpression' ? n.properties.map((p) => p.key?.name ?? p.key?.value) : [];
        if (keys.includes('title') && keys.includes('components') && (keys.includes('custom_id') || keys.includes('customId'))) lines.add(n.loc.start.line);
    });
    return [...lines].map((line) => `${file}:${line}`);
}

test('nobody builds a form the old way, or past the helper', () => {
    assert.deepEqual(FILES.flatMap(pastTheHelper), [],
        'build it with modalForm(customId, title, fields) from core/modal-form.js. node scripts/forms-to-labels.mjs moves an old one over');
});

/** Fields that are read with getTextInputValue although no form has them as a text box any more: discord.js throws there. */
function readAsTextBox(forms, files) {
    const boxes = new Set(), others = new Map();
    for (const form of forms) {
        const kinds = new Map();
        for (const args of buildEveryWay(form)) {
            for (const { component: f } of modalForm(...args).toJSON().components) if (f) kinds.set(f.custom_id, (kinds.get(f.custom_id) ?? false) || f.type !== 4);
        }
        for (const [id, other] of kinds) if (other) others.set(id, form.file); else boxes.add(id);
    }
    return files.flatMap((file) => [...codeOf(file).matchAll(/getTextInputValue\((['"])(\w+)\1\)/g)].map((m) => m[2])
        .filter((id) => others.has(id) && !boxes.has(id)).map((id) => `${file}: "${id}", which is no text box in ${others.get(id)}`));
}

test('a list, a picker, a tick or an upload is not read as a text box', () => {
    const forms = FORMS.filter((f) => !EXAMPLES[f.file] && buildEveryWay(f).every(([, , fields]) => [...fields].some(Boolean)));
    assert.deepEqual(readAsTextBox(forms, FILES), [], 'read it with fieldText(interaction, id) from core/modal-form.js, which understands both');
});

test('the search finds what it is for: in a branch, in another file, in a list, and a field too many', () => {
    moduleAt('core/made-up-names.js', "export const NAMES = { a: 'Short', b: 'A name that is quite a bit longer than the forty-five characters there are' };\nexport const HELP = 'h'.repeat(101);");
    moduleAt('core/made-up-form.js', `
        import { HELP, NAMES } from './made-up-names.js';
        const field = (id, label) => ({ id, label });
        async function open(interaction, kind) {
            const many = await interaction.client.ask();
            await interaction.showModal(modalForm(\`made_up:\${interaction.guild.id}\`, NAMES[kind], [
                { id: 'one', label: many ? 'Fine' : 'Not fine, because this is longer than forty-five characters' },
                { id: 'two', label: 'Two', help: HELP, type: 'select', options: interaction.guild.names.map((n, i) => ({ label: n, value: i })) },
                field('three', 'Three'), many && field('four', 'Four'), { id: 'five', label: 'Five' }, { id: 'six', label: 'Six' },
            ]));
        }
        const send = (interaction) => interaction.fields.getTextInputValue('two') + interaction.fields.getTextInputValue('three');`);
    const forms = formsIn(['core/made-up-form.js']), wrong = check(forms);
    for (const [n, what] of [/title .* is 74 characters long, 45 fit/, /"one": the name .* is 59 characters long, 45 fit/, /"two": the help line is 101 characters long, 100 fit/, /6 fields, 5 fit/].entries()) {
        assert.ok(wrong.some((w) => what.test(w)), `${n + 1}: ${what} in ${wrong.join('\n')}`);
    }
    assert.equal(wrong.length, 4, wrong.join('\n'));
    assert.deepEqual(readAsTextBox(forms, ['core/made-up-form.js']), ['core/made-up-form.js: "two", which is no text box in core/made-up-form.js']);

    moduleAt('core/made-up-old.js', `
        import { ModalBuilder } from 'discord.js';
        interaction.showModal(new ModalBuilder().setCustomId('x'));
        interaction.showModal({ title: 'T', custom_id: 'x', components: [] });
        const form = { customId: 'x', title: 'T', components: [] };`);
    assert.deepEqual(pastTheHelper('core/made-up-old.js'), [2, 3, 4, 5].map((line) => `core/made-up-old.js:${line}`));
    assert.deepEqual(pastTheHelper('core/made-up-form.js'), []);
});

test('Discord\'s rules, as this test knows them, are the ones a form breaks', () => {
    const field = (component, more = {}) => ({ type: 18, label: 'Name', component: { custom_id: 'a', ...component }, ...more });
    const box = { type: 4, style: 1 }, options = (n) => Array.from({ length: n }, (_, i) => ({ label: `${i}`, value: `${i}` }));
    const of = (...components) => refusals({ custom_id: 'x', title: 'T', components });
    assert.deepEqual(of(field(box), { type: 10, content: 'Hello' }), []);
    for (const [form, what] of [
        [of(), /number of fields is 0/], [of(...Array.from({ length: 6 }, (_, n) => field({ ...box, custom_id: `${n}` }))), /number of fields is 6/],
        [of({ type: 1, components: [box] }), /not in a label/], [of(field(box), field(box)), /same id/], [of(field(box, { label: '' })), /name of "a": 0/],
        [of(field({ ...box, value: 'abc', max_length: 2 })), /filled in with: 3/], [of(field({ ...box, min_length: 5, max_length: 2 })), /fewest characters/],
        [of(field({ type: 3, options: options(26), max_values: 1 })), /number of options of "a" is 26/], [of(field({ type: 3, options: [] })), /options of "a" is 0/],
        [of(field({ type: 3, options: options(3), min_values: 0 })), /fewest choices of "a" is 0/], [of(field({ type: 21, options: options(1) })), /options of "a" is 1/],
        [of(field({ type: 19, max_values: 11 })), /most files/], [of(field({ type: 23, required: true })), /cannot be required/], [of(field({ type: 2 })), /does not know/],
    ]) assert.ok(form.length === 1 && what.test(form[0]), `${what}: ${JSON.stringify(form)}`);
});
