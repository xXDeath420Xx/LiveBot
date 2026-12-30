/**
 * The one place that knows what a form question IS.
 *
 * Ticket panels, standalone form panels, the dashboard builder and /support forms all describe the
 * same rows in ticket_form_questions, so they all read their vocabulary from here. Adding a type
 * means adding it to TYPES and nowhere else.
 *
 * A Discord modal holds at most FIVE components, full stop — that ceiling is Discord's, not ours,
 * and it is why buildFormModal() truncates rather than erroring: an over-long form should still
 * open and collect the first five answers instead of failing shut. The dashboard warns about the
 * limit while the form is being built, which is the only place a human can actually act on it.
 */
import { LIMITS, modalForm, shortName, uploadsOf } from './modal-form.js';

/** Discord's hard cap on components in a single modal. */
export const MODAL_FIELD_LIMIT = LIMITS.fields;
/** Discord's hard cap on options in a single select menu. */
export const SELECT_OPTION_LIMIT = LIMITS.options;
/** Discord's hard cap on files in a single upload field. */
export const FILE_LIMIT = LIMITS.files;

/**
 * Discord's caps on the two pieces of text a modal field can show.
 *
 * A field label is 45 characters. A Label component's description is 100. Together they mean the
 * longest question a member can ever READ IN FULL is 100 characters — past that, Discord truncates
 * and there is nothing a bot can do about it. So questions are capped at 100 at authoring time
 * rather than silently cut at display time: a builder that accepts a 300-character question and
 * then shows the member half a sentence is lying to the author.
 */
export const LABEL_LIMIT = LIMITS.label;
export const MAX_QUESTION_LENGTH = LIMITS.help;

/**
 * The heading Discord shows above a field.
 *
 * Precedence: the author's own `field_label` if they wrote one, otherwise the question when it
 * fits, otherwise a word-boundary trim of it. The trim carries no ellipsis so it reads as a
 * heading rather than a chopped sentence — but it IS still the question restated, which is why
 * the editor asks for a real label as soon as a question outgrows 45 characters.
 */
export function headingFor(question) {
    const authored = String(question?.field_label ?? '').trim();
    if (authored) return authored.slice(0, LABEL_LIMIT);
    return labelFor(question?.question_text);
}

/** The word-boundary fallback, exported for the dashboard preview to mirror exactly. */
export const labelFor = (text) => shortName(text);

/**
 * Does the full question need to appear as the field's description?
 *
 * Yes when it cannot fit the heading — either because the author gave a separate short label (so
 * the question lives entirely in the description) or because it is over 45 characters and got
 * trimmed. A short question with no separate label is its own heading and needs nothing more;
 * repeating it there is the duplication this avoids.
 */
export function needsDescription(question) {
    const text = String(question?.question_text ?? question ?? '').trim();
    const authored = String(question?.field_label ?? '').trim();
    if (authored) return authored !== text;
    return text.length > LABEL_LIMIT;
}

/**
 * The stored value for choice #index.
 *
 * Positional rather than the choice text itself, so a choice longer than the 100-character value
 * cap cannot silently record a truncated answer. collectFormAnswers maps it back to the full text
 * using the same question row the modal was built from.
 */
export const optionValue = (index) => `o${index}`;

/** Map a submitted select value back to the choice the member actually picked. */
export function optionTextFor(value, choices) {
    const m = /^o(\d+)$/.exec(String(value ?? ''));
    // Anything that is not a positional token came from a panel posted before this scheme —
    // those carried the choice text as the value, so it is already the answer.
    if (!m) return String(value ?? '');
    return choices[Number(m[1])] ?? String(value ?? '');
}

/**
 * Every answer format a question can use.
 *   needsOptions – the author must supply a choice list
 *   multi        – the answer is a list, so it renders joined
 *   choices      – [fewest, most] choices, where Discord's own limits are tighter than a select menu's
 */
export const TYPES = {
    text:        { label: 'Short Text',       hint: 'One line of free text',                   needsOptions: false, multi: false },
    paragraph:   { label: 'Paragraph',        hint: 'Multi-line free text',                    needsOptions: false, multi: false },
    number:      { label: 'Number',           hint: 'One line, must be numeric',               needsOptions: false, multi: false },
    select:      { label: 'Dropdown',         hint: 'Pick one of your choices',                needsOptions: true,  multi: false },
    radio:       { label: 'Pick One',         hint: 'Every choice in view, one answer',        needsOptions: true,  multi: false, choices: [2, 10] },
    multiselect: { label: 'Checkboxes',       hint: 'Pick any number of your choices',         needsOptions: true,  multi: true  },
    user:        { label: 'User Picker',      hint: 'Pick a server member',                    needsOptions: false, multi: false },
    role:        { label: 'Role Picker',      hint: 'Pick a role',                             needsOptions: false, multi: false },
    channel:     { label: 'Channel Picker',   hint: 'Pick a channel',                          needsOptions: false, multi: false },
    file:        { label: 'Picture or File',  hint: 'Up to 10 pictures or files',              needsOptions: false, multi: true  }
};

export const TYPE_KEYS = Object.keys(TYPES);

export function isValidType(type) {
    return Object.prototype.hasOwnProperty.call(TYPES, type);
}

/**
 * Parse the stored question_options blob into a clean array of choice labels.
 * Tolerates the two shapes that reach it: a JSON array (what the builder writes) and a
 * newline/comma separated string (what a hand-edited row or an older import may hold).
 */
export function parseOptions(raw) {
    if (!raw) return [];
    let list = [];
    if (Array.isArray(raw)) {
        list = raw;
    } else {
        const str = String(raw).trim();
        if (str.startsWith('[')) {
            try { list = JSON.parse(str); } catch { list = []; }
        }
        if (!list.length) list = str.split(/\r?\n|,/);
    }
    return list
        .map(o => (typeof o === 'string' ? o : o?.label ?? ''))
        .map(o => String(o).trim())
        .filter(Boolean)
        .slice(0, SELECT_OPTION_LIMIT);
}

/** Why this choice list does not work for this type, or null. */
export function choicesProblem(type, raw) {
    const { label, needsOptions, choices } = TYPES[type];
    if (!needsOptions) return null;
    const count = parseOptions(raw).length;
    if (!count) return `"${label}" needs at least one choice.`;
    if (!choices || (count >= choices[0] && count <= choices[1])) return null;
    return `"${label}" takes ${choices[0]} to ${choices[1]} choices, which is Discord's limit.${count > choices[1] ? ` For more, use "${TYPES.select.label}".` : ''}`;
}

/** Serialise a choice list back to the stored form. Returns null when the type has no choices. */
export function serialiseOptions(type, raw) {
    if (!TYPES[type]?.needsOptions) return null;
    const list = parseOptions(raw);
    return list.length ? JSON.stringify(list) : null;
}

export { uploadsOf };

/** Is this answer, as a form in progress keeps it, a list of files? */
export const areUploads = (answer) => Array.isArray(answer) && answer.length > 0 && answer.every(f => typeof f?.url === 'string');

export const fileNames = (files) => files.map(f => f.name).join(', ');

/**
 * How a pop-up asks this question, which is also how its answer comes back. A choice question without choices is asked as text rather
 * than thrown away, and one with too many choices to have them all in view as a dropdown.
 */
function askedAs(question) {
    const type = isValidType(question.question_type) ? question.question_type : 'text';
    if (!TYPES[type].needsOptions) return type;
    if (!parseOptions(question.question_options).length) return 'text';
    return choicesProblem(type, question.question_options) ? 'select' : type;
}

/**
 * A question as a field of a pop-up form (core/modal-form.js). The name of a field is short (45 characters), so a question that does not
 * fit there is carried whole by the help line under it and never cut down to something ambiguous.
 */
function fieldFor(question) {
    const type = askedAs(question);
    const typed = ['text', 'paragraph', 'number'].includes(type);
    const text = String(question.question_text || 'Question');
    const field = {
        id: `question_${question.question_id}`,
        label: headingFor(question) || text,
        help: needsDescription(question) ? text : typed ? null : question.placeholder,
        required: question.is_required === undefined ? true : Boolean(question.is_required)
    };
    if (typed) return { ...field, type: type === 'paragraph' ? type : 'text', placeholder: question.placeholder || (type === 'number' ? 'Enter a number' : null) };
    if (!TYPES[type].needsOptions) return { ...field, type, max: type === 'file' ? FILE_LIMIT : 1 };
    const options = parseOptions(question.question_options).map((o, index) => ({ label: o, value: optionValue(index) }));
    return { ...field, type: type === 'radio' ? type : 'select', options, max: type === 'multiselect' ? options.length : 1 };
}

/**
 * Build a modal for a form's questions.
 * @param {object[]} questions rows from ticket_form_questions
 * @param {string} customId the modal's custom id (the submit handler's routing key)
 * @param {string} title modal title (Discord caps it at 45 chars)
 */
export const buildFormModal = (questions, customId, title) => modalForm(customId, title || 'Form', questions.slice(0, MODAL_FIELD_LIMIT).map(fieldFor));

/**
 * Read a submitted modal back into { questionText: answer }.
 * Every value comes back as a display string so submissions render the same everywhere —
 * mentions for pickers, comma-joined labels for multi-selects.
 *
 * A field that isn't present (optional and left blank) yields '' rather than throwing, which is
 * what makes optional questions actually optional. For files the answer is their names;
 * collectFormFiles has the files themselves.
 */
export function collectFormAnswers(interaction, questions) {
    const answers = {};
    for (const question of questions.slice(0, MODAL_FIELD_LIMIT)) {
        const id = `question_${question.question_id}`;
        const type = askedAs(question);
        let value = '';
        try {
            if (type === 'file') {
                value = fileNames(uploadsOf(interaction.fields.getUploadedFiles(id)));
            } else if (type === 'radio') {
                const picked = interaction.fields.getRadioGroup(id);
                value = picked ? optionTextFor(picked, parseOptions(question.question_options)) : '';
            } else if (type === 'select' || type === 'multiselect') {
                const choices = parseOptions(question.question_options);
                value = Array.from(interaction.fields.getStringSelectValues(id) || [])
                    .map(v => optionTextFor(v, choices))
                    .join(', ');
            } else if (type === 'user') {
                value = Array.from(interaction.fields.getSelectedUsers(id)?.keys() || []).map(uid => `<@${uid}>`).join(', ');
            } else if (type === 'role') {
                value = Array.from(interaction.fields.getSelectedRoles(id)?.keys() || []).map(rid => `<@&${rid}>`).join(', ');
            } else if (type === 'channel') {
                value = Array.from(interaction.fields.getSelectedChannels(id)?.keys() || []).map(cid => `<#${cid}>`).join(', ');
            } else {
                value = interaction.fields.getTextInputValue(id) || '';
            }
        } catch {
            // Field absent: the question was optional and the user skipped it.
            value = '';
        }
        answers[question.question_text] = value;
    }
    return answers;
}

/** The files a submitted modal came with: [{ question, files }] for each question that got any (core/form-files.js). */
export function collectFormFiles(interaction, questions) {
    return questions.slice(0, MODAL_FIELD_LIMIT).filter(q => q.question_type === 'file').map(q => {
        let files = [];
        try { files = uploadsOf(interaction.fields.getUploadedFiles(`question_${q.question_id}`)); } catch { /* left empty */ }
        return { question: q.question_text, files };
    }).filter(u => u.files.length);
}

/**
 * Validate answers that carry a rule the modal itself can't enforce.
 * Discord has no numeric input, so 'number' is checked here.
 * @returns {string[]} human-readable problems; empty means the submission is good.
 */
export function validateFormAnswers(answers, questions) {
    const problems = [];
    for (const question of questions.slice(0, MODAL_FIELD_LIMIT)) {
        const value = answers[question.question_text];
        if (question.question_type !== 'number') continue;
        if (!value) continue; // required-ness is Discord's job; blank here means optional+skipped
        if (!/^-?\d+(\.\d+)?$/.test(String(value).trim())) {
            problems.push(`**${question.question_text}** must be a number.`);
        }
    }
    return problems;
}
