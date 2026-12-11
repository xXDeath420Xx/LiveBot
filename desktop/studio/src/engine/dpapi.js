'use strict';
/*
 * studio-engine's safeStorage (Task 2.2): Windows DPAPI for the current user, through crypt32 with koffi, in the shape
 * config.js expects from Electron's safeStorage.
 *
 *   createSafeStorage({ koffi? }) -> { isEncryptionAvailable(), encryptString(text) -> Buffer, decryptString(buf) -> text,
 *                                      encryptBytes(buf) -> Buffer, decryptBytes(buf) -> Buffer }
 *     encryptString  CryptProtectData (CRYPTPROTECT_UI_FORBIDDEN, no entropy): the sealed bytes as a Buffer
 *     decryptString  CryptUnprotectData; throws when Windows cannot open the bytes (config.js reads that as "not saved")
 *     encryptBytes / decryptBytes  the same on raw bytes (Task 2.4: the AES key Electron keeps in Local State is 32 raw
 *                    bytes, not text)
 *   Off Windows, or when crypt32 cannot be loaded, encryption is unavailable and every call throws.
 *
 * The blobs are plain DPAPI. Electron's safeStorage blobs ("v10" + AES-GCM under a DPAPI-sealed key in Local State) are
 * not, so secrets Electron Studio saved cannot be opened with decryptString; import-electron.js (Task 2.4) opens them.
 */
const CRYPTPROTECT_UI_FORBIDDEN = 0x1;

let api = null;
function bind(koffi) {
    if (api) return api;
    const BLOB = koffi.struct('CF_DPAPI_BLOB', { cbData: 'uint32_t', pbData: 'void *' });
    const crypt32 = koffi.load('crypt32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    api = {
        koffi,
        BLOB,
        protect: crypt32.func('int __stdcall CryptProtectData(CF_DPAPI_BLOB *pDataIn, str16 desc, CF_DPAPI_BLOB *entropy, void *reserved, void *prompt, uint32_t flags, _Out_ CF_DPAPI_BLOB *pDataOut)'),
        unprotect: crypt32.func('int __stdcall CryptUnprotectData(CF_DPAPI_BLOB *pDataIn, void *desc, CF_DPAPI_BLOB *entropy, void *reserved, void *prompt, uint32_t flags, _Out_ CF_DPAPI_BLOB *pDataOut)'),
        localFree: kernel32.func('void * __stdcall LocalFree(void *h)'),
        lastError: kernel32.func('uint32_t __stdcall GetLastError()'),
    };
    return api;
}

/** Copies the output blob into a Buffer and frees Windows' copy. */
function takeBlob(w, out) {
    try {
        return out.cbData ? Buffer.from(w.koffi.decode(out.pbData, 'uint8_t', out.cbData)) : Buffer.alloc(0);
    } finally {
        if (out.pbData) w.localFree(out.pbData);
    }
}

function createSafeStorage({ koffi = null, platform = process.platform } = {}) {
    let w = null;
    let loadError = null;
    const load = () => {
        if (w || loadError) return w;
        if (platform !== 'win32') { loadError = new Error('Encryption is not available.'); return null; }
        try { w = bind(koffi || require('koffi')); } catch (e) { loadError = e; }
        return w;
    };
    function protect(input) {
        const lib = load();
        if (!lib) throw new Error('Encryption is not available.');
        const out = {};
        const ok = lib.protect({ cbData: input.length, pbData: input.length ? input : Buffer.alloc(1) }, null, null, null, null, CRYPTPROTECT_UI_FORBIDDEN, out);
        if (!ok) throw new Error(`Windows could not protect the text (error ${lib.lastError()})`);
        return takeBlob(lib, out);
    }
    function unprotect(buf) {
        const lib = load();
        if (!lib) throw new Error('Decryption is not available.');
        if (!Buffer.isBuffer(buf)) throw new TypeError('decryptString needs a Buffer');
        if (!buf.length) throw new Error('Windows could not open the protected text (empty)');
        const out = {};
        const ok = lib.unprotect({ cbData: buf.length, pbData: buf }, null, null, null, null, CRYPTPROTECT_UI_FORBIDDEN, out);
        if (!ok) throw new Error(`Windows could not open the protected text (error ${lib.lastError()})`);
        return takeBlob(lib, out);
    }
    return {
        isEncryptionAvailable: () => !!load(),
        encryptString: (text) => protect(Buffer.from(String(text), 'utf8')),
        decryptString: (buf) => unprotect(buf).toString('utf8'),
        encryptBytes(buf) {
            if (!Buffer.isBuffer(buf)) throw new TypeError('encryptBytes needs a Buffer');
            return protect(buf);
        },
        decryptBytes: (buf) => unprotect(buf),
    };
}

module.exports = { createSafeStorage };
