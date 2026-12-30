'use strict';
/*
 * Voice browser: which program Windows opens web addresses with (the default browser), for the choice "Automatic".
 *
 *   createDefaultBrowser({ query = askWindows, logger = null }) → defaultBrowser() → the full path of its .exe, or null
 *       null: Windows named none, named something without a program file, or could not be asked. Never throws; a failure is
 *       logged once. Read at every call (well under a millisecond), so a change in Windows' settings counts at once.
 *   askWindows(koffi?) → string | null   AssocQueryStringW (shlwapi) for the protocol https with the user's own choice.
 *       The registry is not read for it: Windows keeps the choice in more than one place there (UserChoice and, on newer
 *       versions, UserChoiceLatest), and the older one can name a browser the person has moved away from.
 *
 * web-browser.js decides what to do with the path: it is used only when it is one of the browsers Studio knows.
 */
const ASSOCF_NOTRUNCATE = 0x20;
const ASSOCF_IS_PROTOCOL = 0x1000;
const ASSOCSTR_EXECUTABLE = 2;
const CHARS = 1024;

let assocQueryString = null;

function askWindows(koffi = null) {
    if (process.platform !== 'win32') return null;
    assocQueryString ||= (koffi || require('koffi')).load('shlwapi.dll')
        .func('int32_t __stdcall AssocQueryStringW(uint32_t flags, uint32_t str, str16 assoc, str16 extra, _Out_ void *out, _Inout_ uint32_t *size)');
    const out = Buffer.alloc(CHARS * 2);
    const size = [CHARS];
    if (assocQueryString(ASSOCF_IS_PROTOCOL | ASSOCF_NOTRUNCATE, ASSOCSTR_EXECUTABLE, 'https', 'open', out, size) !== 0) return null;
    const text = out.toString('utf16le');
    return text.slice(0, Math.max(0, text.indexOf('\0'))) || null;
}

function createDefaultBrowser({ query = askWindows, logger = null } = {}) {
    let told = false;
    return function defaultBrowser() {
        try {
            const p = query();
            return typeof p === 'string' && p.trim() ? p.trim() : null;
        } catch (e) {
            if (!told) { try { logger?.warn?.('[web-default] Windows would not name the default browser', { error: e?.message }); } catch { /* logging must not break */ } }
            told = true;
            return null;
        }
    };
}

module.exports = { createDefaultBrowser, askWindows };
