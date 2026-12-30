/**
 * What somebody presses or chooses has to be on the message it comes with.
 *
 * Discord sends that message along with every press, next to the id of the button as the client sent it. It seems to compare the two
 * itself but documents that nowhere, and a message can be redrawn between drawing and pressing. So this is a second lock. It must never
 * stop an honest press: it says no only when the message shows its buttons and this one is not among them, and in words that fit
 * somebody whose message has just changed. Who may press a button stays with each handler.
 *
 *   isOnItsMessage(interaction)   true or false; null when the message came without any buttons, so that nothing can be said
 *   openedFrom(interaction, id)   was this button on the message? For a form that belongs to one button, and for a button whose id
 *                                 alone says what it does (a role without a saved panel): those need a yes, null is not enough
 *   countPress(kind, customId)    how often it was refused or let through since the start, per kind of button, for the log
 */

/** Every part of a message, also inside rows, sections and containers; raw or as discord.js objects. */
const partsOf = (components) => (Array.isArray(components) ? components : [])
    .flatMap((part) => (part ? [part, part.accessory, ...partsOf(part.components)] : []))
    .filter(Boolean);
const idOf = (part) => part.customId ?? part.custom_id ?? part.data?.custom_id ?? null;
const partWithId = (parts, customId) => parts.find((part) => idOf(part) === customId);

export function isOnItsMessage(interaction) {
    const parts = partsOf(interaction.message?.components).filter(idOf);
    if (!parts.length) return null;
    const part = partWithId(parts, interaction.customId);
    if (!part) return false;
    // Members, roles and channels come from Discord's own lists; the choices of a string menu are ours.
    if (!interaction.isStringSelectMenu?.()) return true;
    const offered = new Set((part.options ?? part.data?.options ?? []).map((option) => option.value));
    return interaction.values.every((value) => offered.has(value));
}

export const openedFrom = (interaction, buttonId) => Boolean(partWithId(partsOf(interaction.message?.components), buttonId));

const counts = new Map();
/** 'rr_123456789012345678' and 'build_do:k3x' count as `rr_#` and `build_do`. */
export function countPress(kind, customId) {
    const name = String(customId).split(':')[0].replace(/\d+/g, '#');
    const count = (counts.get(`${kind} ${name}`) ?? 0) + 1;
    counts.set(`${kind} ${name}`, count);
    return `${name}, ${count} since the start`;
}

export const HAS_CHANGED = 'This has changed in the meantime, so nothing was done. Please press again.';
