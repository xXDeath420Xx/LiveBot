/*
 * The one way to build a pop-up form (a Discord modal) and to read what came back.
 *
 * Since 25 August 2025 each field sits in a Label: a name, a help line under it, and one text box, list, picker or upload. A text
 * box in an action row, the way before that, is deprecated (docs.discord.com/developers/components/reference, 29 December 2026).
 * tests/every-form.test.js finds every form of the bot, builds it with long values, and fails for one that is built past this file.
 *
 *   modalForm(customId, title, fields) → for interaction.showModal()
 *     A field is { id, label, type, ... }. false or null in its place is no field, so that one can depend on something.
 *       help             the line under the name, for what people have to know while they fill it in. A placeholder is gone as
 *                        soon as they type, and never seen in a box that is filled in already
 *       required: false  may stay empty
 *       type             'text' (when it says nothing) and 'paragraph'   value, placeholder, min, max (characters)
 *                        'select'                      options, value, placeholder, max (how many may be chosen)
 *                        'radio'                       options (2 to 10, all in view), value
 *                        'check'                       one box to tick; value: true when it is ticked at first
 *                        'user', 'role', 'channel'     value (one id or several), placeholder, max, channelTypes
 *                        'file'                        max (up to 10)
 *       options          words, or { label, value, description, emoji }. A long name is shown short, with its whole wording under it
 *     { note: '...' } is text between the fields.
 *     What is too long is cut and what is too many is left out, so a form with somebody's long name in it still opens. A text that a
 *     box is filled in with may be saved again: where it does not fit, the help line says that a part is missing.
 *
 *   formProblems(customId, title, fields) → what was cut or left out, in words. The test asks it; [] is a form that fits
 *
 *   fieldText(interaction, id) → what came back, as text: what was typed, the value of the option that was chosen, 'yes' for a tick,
 *                        the id of a member, role or channel, the address of a file; several with ", " between them. '' for nothing
 *   fieldFiles(interaction, id) → [{ name, size, url }]
 *     Both read a form of the old kind just as well: one may be open while the bot restarts. A field that was a text box and is a
 *     list now therefore keeps its id, and its options have the words people used to type as their values.
 */
import {
    ChannelSelectMenuBuilder, CheckboxBuilder, ComponentType, FileUploadBuilder, LabelBuilder, ModalBuilder, RadioGroupBuilder, RoleSelectMenuBuilder,
    StringSelectMenuBuilder, TextDisplayBuilder, TextInputBuilder, TextInputStyle, UserSelectMenuBuilder,
} from 'discord.js';
import { cutText } from './long-text.js';

/** Discord's own limits, in characters or in number. */
export const LIMITS = Object.freeze({
    fields: 5, customId: 100, title: 45, label: 45, help: 100, text: 4000, note: 4000, placeholder: 100, listPlaceholder: 150,
    // For the name of an option the documentation says 100 as well, but one of 62 characters once kept a form from opening
    option: 45, optionHelp: 100, optionValue: 100, options: 25, radioFrom: 2, radioTo: 10, picks: 25, files: 10,
});
const BOXES = ['text', 'paragraph'], PICKERS = ['user', 'role', 'channel'];
const TYPES = [...BOXES, 'select', 'radio', 'check', ...PICKERS, 'file'];

const words = (value) => (value === null || value === undefined ? '' : String(value));
const list = (value) => (Array.isArray(value) ? value : [value]).map(words).filter(Boolean);

/** The start of a long text as a name: up to the end of a word and without an ellipsis, so it reads as a name and not as half a sentence. */
export function shortName(text) {
    const full = words(text).trim();
    if (full.length <= LIMITS.label) return full;
    const head = cutText(full, LIMITS.label), space = head.lastIndexOf(' ');
    // The hard cut is only for one unbroken word of that length
    return (space > 12 ? head.slice(0, space) : head).replace(/[\s,;:.\-–—]+$/, '') || head;
}

/** The form as it can be shown, and what had to be changed for that. */
function fit(customId, title, fields) {
    const problems = [];
    const say = (text) => { problems.push(text); };
    const cut = (what, value, max) => {
        const text = words(value);
        if (text.length <= max) return text;
        say(`${what} is ${text.length} characters long, ${max} fit`);
        return `${cutText(text, max - 1)}…`;
    };

    if (!words(customId) || words(customId).length > LIMITS.customId) say(`the custom id "${customId}" has to be 1 to ${LIMITS.customId} characters long`);
    let entries = fields.filter(Boolean);
    if (!entries.length) say('it has no field');
    if (entries.length > LIMITS.fields) {
        say(`${entries.length} fields, ${LIMITS.fields} fit`);
        entries = entries.slice(0, LIMITS.fields);
    }
    const ids = new Set();

    const fitted = entries.map((field) => {
        if ('note' in field) return { note: cut('a note', field.note, LIMITS.note) };
        const id = words(field.id), at = `"${id}"`;
        if (!id || id.length > LIMITS.customId) say(`the id ${at} has to be 1 to ${LIMITS.customId} characters long`);
        if (ids.has(id)) say(`two fields have the id ${at}`);
        ids.add(id);

        let type = { [TextInputStyle.Short]: 'text', [TextInputStyle.Paragraph]: 'paragraph' }[field.type] ?? field.type ?? 'text';
        if (!TYPES.includes(type)) { say(`${at}: there is no type "${type}"`); type = 'text'; }
        let options = null;
        if (type === 'select' || type === 'radio') {
            options = (field.options ?? []).map((o) => (typeof o === 'object' ? o : { label: o, value: o })).map((o) => {
                const name = words(o.label).trim(), help = words(o.description) || (name.length > LIMITS.option ? name : '');
                if (o.description && name.length > LIMITS.option) say(`${at}: the option "${name}" is ${name.length} characters long, ${LIMITS.option} fit beside a description`);
                return {
                    label: shortName(name), value: words(o.value ?? o.label), ...(o.emoji ? { emoji: o.emoji } : {}),
                    ...(help ? { description: cut(`${at}: what stands under the option "${shortName(name)}"`, help, LIMITS.optionHelp) } : {}),
                };
            });
            if (options.some((o) => !o.label)) { say(`${at}: an option without a name`); options = options.filter((o) => o.label); }
            for (const [n, o] of options.entries()) {
                if (!o.value || o.value.length > LIMITS.optionValue) say(`${at}: the value of "${o.label}" has to be 1 to ${LIMITS.optionValue} characters long`);
                if (options.findIndex((x) => x.value === o.value) !== n) say(`${at}: two options have the value "${o.value}"`);
            }
            if (options.length > LIMITS.options) { say(`${at}: ${options.length} options, ${LIMITS.options} fit`); options = options.slice(0, LIMITS.options); }
            if (type === 'radio' && (options.length < LIMITS.radioFrom || options.length > LIMITS.radioTo)) { say(`${at}: ${options.length} options, ${LIMITS.radioFrom} to ${LIMITS.radioTo} fit with "radio"`); type = 'select'; }
            if (!options.length) { say(`${at}: a list without options`); type = 'text'; }
        }

        const label = cut(`${at}: the name "${words(field.label)}"`, field.label, LIMITS.label);
        if (!label) say(`${at} has no name`);
        const out = { id, type, label: label || id || '?', required: field.required !== false, options };
        const help = cut(`${at}: the help line`, field.help, LIMITS.help);
        if (help) out.help = help;
        const placeholder = cut(`${at}: the placeholder`, field.placeholder, BOXES.includes(type) ? LIMITS.placeholder : LIMITS.listPlaceholder);
        if (placeholder) out.placeholder = placeholder;

        if (BOXES.includes(type)) {
            if (field.min) out.min = Number(field.min);
            if (field.max) out.max = Number(field.max);
            if (out.max > LIMITS.text) { say(`${at}: up to ${out.max} characters, ${LIMITS.text} fit`); out.max = LIMITS.text; }
            if (out.min > (out.max ?? LIMITS.text)) { say(`${at}: at least ${out.min} characters, but at most ${out.max ?? LIMITS.text}`); delete out.min; }
            const value = words(field.value), most = out.max ?? LIMITS.text;
            if (value.length > most) {
                say(`${at}: it is filled in with ${value.length} characters, ${most} fit`);
                out.help = `Only the first ${most} of ${value.length} characters fit in here.`;   // it may be saved again, so say what is missing
            }
            out.value = cutText(value, most);
        } else if (type === 'check') out.value = field.value === true;
        else {
            const most = { select: options?.length, file: LIMITS.files }[type] ?? LIMITS.picks;
            out.max = Number(field.max) || 1;
            if (out.max > most) { say(`${at}: up to ${out.max} at once, ${most} fit`); out.max = most; }
            out.value = list(field.value).filter((v) => !options || options.some((o) => o.value === v)).slice(0, out.max);
            if (field.channelTypes) out.channelTypes = field.channelTypes;
        }
        return out;
    });
    return { title: cut(`the title "${words(title)}"`, title, LIMITS.title), fields: fitted, problems };
}

/** What stands in the Label: its method, and the component. */
function partOf(f) {
    if (BOXES.includes(f.type)) {
        const box = new TextInputBuilder().setCustomId(f.id).setStyle(f.type === 'paragraph' ? TextInputStyle.Paragraph : TextInputStyle.Short).setRequired(f.required);
        if (f.placeholder) box.setPlaceholder(f.placeholder);
        if (f.value) box.setValue(f.value);
        if (f.min) box.setMinLength(f.min);
        if (f.max) box.setMaxLength(f.max);
        return ['setTextInputComponent', box];
    }
    if (f.type === 'check') return ['setCheckboxComponent', new CheckboxBuilder().setCustomId(f.id).setDefault(f.value)];
    if (f.type === 'radio') {
        return ['setRadioGroupComponent', new RadioGroupBuilder().setCustomId(f.id).setRequired(f.required)
            .addOptions(f.options.map(({ emoji, ...o }) => ({ ...o, ...(f.value.includes(o.value) ? { default: true } : {}) })))];
    }
    const Menu = { select: StringSelectMenuBuilder, user: UserSelectMenuBuilder, role: RoleSelectMenuBuilder, channel: ChannelSelectMenuBuilder, file: FileUploadBuilder }[f.type];
    const menu = new Menu().setCustomId(f.id).setRequired(f.required).setMinValues(f.required ? 1 : 0).setMaxValues(f.max);
    if (f.type === 'file') return ['setFileUploadComponent', menu];
    if (f.placeholder) menu.setPlaceholder(f.placeholder);
    if (f.type === 'select') return ['setStringSelectMenuComponent', menu.addOptions(f.options.map((o) => ({ ...o, ...(f.value.includes(o.value) ? { default: true } : {}) })))];
    if (f.type === 'user') return ['setUserSelectMenuComponent', f.value.length ? menu.setDefaultUsers(...f.value) : menu];
    if (f.type === 'role') return ['setRoleSelectMenuComponent', f.value.length ? menu.setDefaultRoles(...f.value) : menu];
    if (f.channelTypes) menu.addChannelTypes(...f.channelTypes);
    return ['setChannelSelectMenuComponent', f.value.length ? menu.setDefaultChannels(...f.value) : menu];
}

export function modalForm(customId, title, fields) {
    const form = fit(customId, title, fields);
    const modal = new ModalBuilder().setCustomId(words(customId)).setTitle(form.title);
    for (const f of form.fields) {
        if ('note' in f) { modal.addTextDisplayComponents(new TextDisplayBuilder().setContent(f.note)); continue; }
        const label = new LabelBuilder().setLabel(f.label);
        if (f.help) label.setDescription(f.help);
        const [set, part] = partOf(f);
        modal.addLabelComponents(label[set](part));
    }
    return modal;
}

export const formProblems = (customId, title, fields) => fit(customId, title, fields).problems;

/** The files of an upload (a Collection of attachments, or null) as { name, size, url }; core/form-files.js posts them. */
export const uploadsOf = (attachments) => [...(attachments?.values?.() ?? [])]
    .map((a) => ({ name: String(a.name || 'file').slice(0, 200), size: Number(a.size) || 0, url: a.url }));

export const fieldFiles = (interaction, id) => uploadsOf(interaction.fields?.fields?.get(id)?.attachments);

export function fieldText(interaction, id) {
    const all = interaction.fields?.fields;
    if (!all) { try { return words(interaction.fields.getTextInputValue(id)); } catch { return ''; } }   // a stand-in in a test
    const field = all.get(id);
    if (!field) return '';
    if (field.type === ComponentType.FileUpload) return fieldFiles(interaction, id).map((f) => f.url).join(', ');
    if (Array.isArray(field.values)) return field.values.join(', ');
    if (typeof field.value === 'boolean') return field.value ? 'yes' : '';
    return words(field.value);
}
