/*
 * The in-memory set of members who opted out of voice transcription (voice_transcription_optouts), with a
 * "loaded" flag. Pure: no database, so it is unit-tested; core/voice-transcription-manager.js fills it.
 *
 * has()     the answer the transcription itself has always used (unknown = not opted out; the manager
 *           refuses to start a session until the list loaded).
 * strict()  for the translation paths, which can run in a process that never started a session: until the
 *           list has loaded successfully, EVERYONE counts as opted out, so nobody is translated or spoken
 *           on a guess.
 */
export function createOptOutState() {
    const ids = new Set();
    let loaded = false;
    return {
        has: (userId) => ids.has(String(userId)),
        strict: (userId) => !loaded || ids.has(String(userId)),
        add: (userId) => { ids.add(String(userId)); },
        remove: (userId) => { ids.delete(String(userId)); },
        /** The whole list arrived: take it and mark the state loaded. */
        load(userIds) { for (const id of userIds) ids.add(String(id)); loaded = true; },
        get loaded() { return loaded; },
    };
}
