/*
 * What only our own copy of the bot knows: ids of single servers and roles, and what was read out of one server's history. It stands in
 * config/private/, which .publishignore keeps out of the public copy. There, and in anybody's own copy, the folder is missing and every
 * value is `none`: the feature behind it does nothing, as on a server it was never made for.
 *
 *   privateValue('weeklyPolls', null)        a value of config/private/values.js, or what stands for "not here"
 *   privateFile('takeover-profiles.js')      everything a file of that folder exports, or {}
 *
 * New code: a value for one server belongs into the database (a setting) first, and here only when a page for it would help nobody else.
 */
export async function privateFile(name) {
    try {
        return await import(new URL(`../config/private/${name}`, import.meta.url).href);
    } catch (e) {
        if (e.code === 'ERR_MODULE_NOT_FOUND') return {};
        throw e;   // the file is there and broken: say so at the start, not by a feature that has gone quiet
    }
}

const { default: values = {} } = await privateFile('values.js');

export const privateValue = (name, none = null) => values[name] ?? none;
