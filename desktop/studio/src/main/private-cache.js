'use strict';
/*
 * 0.2.31: the privacy-guard check for transcripts, with the prepared word list rebuilt only when the words change.
 * The list is read on every call, so an edit in Settings applies to the very next transcript; nothing is cached across
 * a change (a stale list would let a private word through). Pure: the guard functions are passed in.
 *   createPrivateCheck({ getWords, prepareWords, containsPrivate }) → (text) => boolean
 */
function createPrivateCheck({ getWords, prepareWords, containsPrivate }) {
    let key = null, prepared = null;
    return (text) => {
        const list = getWords() || [];
        const k = JSON.stringify(list);
        if (k !== key) { prepared = prepareWords(list); key = k; }
        return containsPrivate(text, prepared);
    };
}
module.exports = { createPrivateCheck };
