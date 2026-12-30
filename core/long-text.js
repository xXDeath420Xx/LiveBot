/*
 * Text of any length that people wrote, on its way into embeds, and back to them when it could not be posted.
 *
 * Discord takes 1024 characters in a field, 25 fields in an embed, 10 embeds in a message, and 6000 characters in all embeds of one
 * message TOGETHER (docs.discord.com/developers/resources/message). A form can hold far more, so:
 *
 *   embedsOf(first, rows, makeEmbed)   the rows { name, value, inline } as fields: a long value goes on in the next field, and a full
 *                                      embed in a new one. Nothing is left out
 *   messagesOf(embeds)                 the same embeds, as many as fit in each message: [[embed, embed], [embed]]
 *   giveBack(sentence, texts)          what to answer when it did not work: the sentence, and what they wrote as a file. A form is
 *                                      gone once it was sent, so without this their text is too
 *   typedIn(interaction)               what somebody typed into a pop-up form, for giveBack()
 *   cutText(text, max)                 the start of a text for a name or a title, never half of an emoji or a styled letter
 */
import { AttachmentBuilder, ComponentType } from 'discord.js';

const FIELD = 1024, FIELDS = 25, EMBEDS = 10, MESSAGE = 6000, NAME = 250, MORE = ' (continued)';
/** Room for what is added to an embed later, such as its title. */
const EMBED = 5800;

export function cutText(text, max) {
    const full = String(text ?? '');
    if (full.length <= max) return full;
    const last = full.charCodeAt(max - 1);
    return full.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** The whole text in parts of at most `max` characters, parted after a space or a line break where there is one near the end. */
export function pieces(text, max = FIELD) {
    const out = [];
    let rest = String(text ?? '');
    while (rest.length > max) {
        const part = cutText(rest, max), space = Math.max(part.lastIndexOf(' '), part.lastIndexOf('\n'));
        const at = space > max * 0.6 ? space + 1 : part.length;
        out.push(rest.slice(0, at));
        rest = rest.slice(at);
    }
    return [...out, rest].filter((part) => part.trim());   // Discord refuses a field with nothing but spaces in it
}

export function embedLength(embed) {
    const e = embed.data ?? embed;
    return [e.title, e.description, e.footer?.text, e.author?.name, ...(e.fields ?? []).flatMap((f) => [f.name, f.value])].reduce((n, t) => n + (t ?? '').length, 0);
}

export function embedsOf(first, rows, makeEmbed) {
    const embeds = [first];
    for (const { name, value, inline = false } of rows) {
        const parts = pieces(value), title = cutText(name, NAME).trim() || 'Text';
        for (const [n, part] of (parts.length ? parts : ['-']).entries()) {
            const field = { name: n ? `${cutText(title, NAME - MORE.length)}${MORE}` : title, value: part, ...(inline && parts.length < 2 ? { inline: true } : {}) };
            let e = embeds.at(-1);
            if ((e.data.fields ?? []).length >= FIELDS || embedLength(e) + field.name.length + part.length > EMBED) embeds.push(e = makeEmbed());
            e.addFields(field);
        }
    }
    return embeds;
}

export function messagesOf(embeds) {
    const messages = [];
    let size = Infinity;
    for (const embed of embeds) {
        const own = embedLength(embed);
        if (size + own > MESSAGE || messages.at(-1).length >= EMBEDS) { messages.push([]); size = 0; }
        messages.at(-1).push(embed);
        size += own;
    }
    return messages;
}

/** 'suggestion_details' -> 'Suggestion details' */
const nameOf = (id) => { const words = id.replace(/[_-]+/g, ' ').trim(); return words.charAt(0).toUpperCase() + words.slice(1); };

export const typedIn = (interaction) => Object.fromEntries([...(interaction.fields?.fields?.values?.() ?? [])]
    .filter((f) => f.type === ComponentType.TextInput && f.value?.trim()).map((f) => [nameOf(f.customId), f.value]));

/** @param {Record<string, string>} texts  { what it is: what they wrote } */
export function giveBack(sentence, texts) {
    const written = Object.entries(texts ?? {}).filter(([, text]) => String(text ?? '').trim());
    if (!written.length) return { content: sentence };
    return {
        content: `${sentence} What you wrote is in the attached file.`,
        files: [new AttachmentBuilder(Buffer.from(written.map(([name, text]) => `${name}\n${text}\n`).join('\n'), 'utf8'), { name: 'your-text.txt' })],
    };
}

export default { cutText, pieces, embedLength, embedsOf, messagesOf, typedIn, giveBack };
