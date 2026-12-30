/*
 * A pop-up form from the button to its reader. openForm() presses the button; fillIn() answers what opened, read by discord.js's own
 * classes, and refuses what Discord would not let somebody send; sendForm() hands it to its reader. oldForm() is a form of the kind before
 * (text boxes in rows) that was open while the bot restarted.
 */
import assert from 'node:assert/strict';
import { ModalSubmitFields, ModalSubmitInteraction } from 'discord.js';

const client = { users: { _add: (user) => user }, channels: { _add: (channel) => channel } };
const fieldsOf = (components, resolved = {}) => new ModalSubmitFields(components.map((c) => ModalSubmitInteraction.transformComponent(c, resolved, { client })), resolved);
const PICKED = { 5: 'users', 6: 'roles', 8: 'channels' };   // what a picker's ids are looked up in

/**
 * @param {object} form  what showModal() was given
 * @param {object} answers  { id: text | value of an option or id of a member, role or channel | [several] | true for a tick | [{ name, size, url }] for an upload }
 * @returns {{ customId: string, fields: ModalSubmitFields }}
 */
export function fillIn(form, answers = {}) {
    const json = form.toJSON?.() ?? form, resolved = { attachments: {} }, unknown = new Set(Object.keys(answers));
    const refuse = (id, why) => { throw new Error(`Discord would not send this form: "${id}" ${why}`); };
    const components = json.components.filter((c) => c.type === 18).map(({ component: f }) => {
        const id = f.custom_id, given = answers[id], must = f.required !== false, sent = { type: f.type, custom_id: id };
        unknown.delete(id);
        if (f.type === 4) {
            sent.value = String(given ?? f.value ?? '');
            if (must && !sent.value) refuse(id, 'is empty');
            if (sent.value && sent.value.length < (f.min_length ?? 0)) refuse(id, 'is too short');
            if (sent.value.length > (f.max_length ?? 4000)) refuse(id, 'is too long');
            return { type: 18, component: sent };
        }
        if (f.type === 23) return { type: 18, component: { ...sent, value: given ?? f.default ?? false } };
        const list = given === undefined ? (f.options ?? []).filter((o) => o.default).map((o) => o.value) : [given].flat();
        if (must && !list.length) refuse(id, 'is empty');
        for (const v of list) if (f.options && !f.options.some((o) => o.value === String(v))) refuse(id, `has no "${v}"`);
        if (f.type === 21) return { type: 18, component: { ...sent, value: list.length ? String(list[0]) : null } };
        if (list.length > (f.max_values ?? 1)) refuse(id, 'has too many');
        if (PICKED[f.type]) for (const v of list) (resolved[PICKED[f.type]] ??= {})[v] = { id: v };
        if (f.type !== 19) return { type: 18, component: { ...sent, values: list.map(String) } };
        sent.values = list.map((file, n) => {
            const key = `90000000000000000${n}`;
            resolved.attachments[key] = { id: key, filename: file.name, size: file.size ?? 1000, url: file.url, proxy_url: file.url };
            return key;
        });
        return { type: 18, component: sent };
    });
    if (unknown.size) throw new Error(`the form has no ${[...unknown].join(', ')}`);
    return { customId: json.custom_id, fields: fieldsOf(components, resolved) };
}

export const oldForm = (customId, answers) => ({
    customId, fields: fieldsOf(Object.entries(answers).map(([custom_id, value]) => ({ type: 1, components: [{ type: 4, custom_id, value }] }))),
});

/** The form a button opens. `interaction`: what the handler needs of it. */
export async function openForm(handler, interaction) {
    let form = null;
    const said = [], say = async (m) => { said.push(m.content ?? m); };
    await handler({ isButton: () => true, isModalSubmit: () => false, reply: say, ...interaction, showModal: async (m) => { form = m.toJSON(); } });
    assert.ok(form, `no form opened: ${said}`);
    return form;
}

/** What the reader of a form said, as messages. */
export async function sendForm(handler, interaction, form) {
    const said = [], say = async (m) => { said.push(typeof m === 'string' ? { content: m } : m); };
    const sent = { isButton: () => false, isModalSubmit: () => true, ...interaction, ...form, reply: say, editReply: say, deferReply: async () => { sent.deferred = true; } };
    await handler(sent);
    return said;
}
