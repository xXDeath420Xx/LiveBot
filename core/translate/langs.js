/**
 * Languages the translation feature supports: the 50 LibreTranslate (Argos) languages, and the lookups
 * that map flag emoji, Discord locales and Whisper language names onto them. Pure: no I/O.
 *
 * Codes are Argos/LibreTranslate codes (so 'pb' is Brazilian Portuguese and 'zt' Traditional Chinese).
 * A missing piece disables one feature, never the language: no flag means no reaction trigger, no
 * Piper voice means it cannot be read aloud (voice: null), no whisper code means speech is recognised
 * with language=auto.
 *
 * Row format: code | English label | native name | flags | Piper voice | whisper code | Google code | Discord locales
 * ('-' means none). Whisper codes were checked against whisper.cpp's g_lang table; Google codes against
 * translate.google.com (the @vitalets package ships no list and passes the code straight through).
 */
const TABLE = `
en | English | English | 🇬🇧 🇺🇸 | ryan | en | en | en-GB en-US
ar | Arabic | العربية | 🇸🇦 🇪🇬 🇦🇪 | kareem | ar | ar | -
az | Azerbaijani | Azərbaycanca | 🇦🇿 | - | az | az | -
bg | Bulgarian | Български | 🇧🇬 | dimitar | bg | bg | bg
bn | Bengali | বাংলা | 🇧🇩 | - | bn | bn | -
ca | Catalan | Català | 🇦🇩 | upc_ona | ca | ca | -
cs | Czech | Čeština | 🇨🇿 | jirka | cs | cs | cs
da | Danish | Dansk | 🇩🇰 | - | da | da | da
de | German | Deutsch | 🇩🇪 🇦🇹 🇨🇭 | thorsten | de | de | de
el | Greek | Ελληνικά | 🇬🇷 🇨🇾 | rapunzelina | el | el | el
eo | Esperanto | Esperanto | - | - | - | eo | -
es | Spanish | Español | 🇪🇸 🇲🇽 🇦🇷 🇨🇴 | davefx | es | es | es-ES es-419
et | Estonian | Eesti | 🇪🇪 | - | et | et | -
eu | Basque | Euskara | - | - | eu | eu | -
fa | Persian | فارسی | 🇮🇷 | reza_ibrahim | fa | fa | -
fi | Finnish | Suomi | 🇫🇮 | harri | fi | fi | fi
fr | French | Français | 🇫🇷 | siwis | fr | fr | fr
ga | Irish | Gaeilge | 🇮🇪 | - | - | ga | -
gl | Galician | Galego | - | - | gl | gl | -
he | Hebrew | עברית | 🇮🇱 | - | he | iw | -
hi | Hindi | हिन्दी | 🇮🇳 | pratham | hi | hi | hi
hu | Hungarian | Magyar | 🇭🇺 | anna | hu | hu | hu
id | Indonesian | Bahasa Indonesia | 🇮🇩 | news_tts | id | id | id
it | Italian | Italiano | 🇮🇹 | paola | it | it | it
ja | Japanese | 日本語 | 🇯🇵 | - | ja | ja | ja
ko | Korean | 한국어 | 🇰🇷 | - | ko | ko | ko
ky | Kyrgyz | Кыргызча | 🇰🇬 | - | - | ky | -
lt | Lithuanian | Lietuvių | 🇱🇹 | - | lt | lt | lt
lv | Latvian | Latviešu | 🇱🇻 | aivars | lv | lv | -
ms | Malay | Bahasa Melayu | 🇲🇾 | - | ms | ms | -
nb | Norwegian | Norsk | 🇳🇴 | talesyntese | no | no | no
nl | Dutch | Nederlands | 🇳🇱 | mls | nl | nl | nl
pb | Portuguese (Brazil) | Português (Brasil) | 🇧🇷 | cadu | pt | pt | pt-BR
pl | Polish | Polski | 🇵🇱 | darkman | pl | pl | pl
pt | Portuguese | Português | 🇵🇹 | tugão | pt | pt | -
ro | Romanian | Română | 🇷🇴 | mihai | ro | ro | ro
ru | Russian | Русский | 🇷🇺 | denis | ru | ru | ru
sk | Slovak | Slovenčina | 🇸🇰 | lili | sk | sk | -
sl | Slovenian | Slovenščina | 🇸🇮 | artur | sl | sl | -
sq | Albanian | Shqip | 🇦🇱 | - | sq | sq | -
sv | Swedish | Svenska | 🇸🇪 | lisa | sv | sv | sv-SE
sw | Swahili | Kiswahili | 🇰🇪 🇹🇿 | lanfrica | sw | sw | -
th | Thai | ไทย | 🇹🇭 | - | th | th | th
tl | Tagalog | Tagalog | 🇵🇭 | - | tl | tl | -
tr | Turkish | Türkçe | 🇹🇷 | dfki | tr | tr | tr
uk | Ukrainian | Українська | 🇺🇦 | ukrainian_tts | uk | uk | uk
ur | Urdu | اردو | 🇵🇰 | - | ur | ur | -
vi | Vietnamese | Tiếng Việt | 🇻🇳 | vais1000 | vi | vi | vi
zh | Chinese (simplified) | 中文（简体） | 🇨🇳 | huayan | zh | zh-CN | zh-CN
zt | Chinese (traditional) | 中文（繁體） | 🇹🇼 🇭🇰 | - | zh | zh-TW | zh-TW
`;

/** whisper.cpp g_lang: code to the full lowercase name whisper reports for it (only codes we use). */
const WHISPER_NAMES = {
    en: 'english', zh: 'chinese', de: 'german', es: 'spanish', ru: 'russian', ko: 'korean', fr: 'french',
    ja: 'japanese', pt: 'portuguese', tr: 'turkish', pl: 'polish', ca: 'catalan', nl: 'dutch', ar: 'arabic',
    sv: 'swedish', it: 'italian', id: 'indonesian', hi: 'hindi', fi: 'finnish', vi: 'vietnamese', he: 'hebrew',
    uk: 'ukrainian', el: 'greek', ms: 'malay', cs: 'czech', ro: 'romanian', da: 'danish', hu: 'hungarian',
    no: 'norwegian', th: 'thai', ur: 'urdu', bg: 'bulgarian', lt: 'lithuanian', sk: 'slovak', fa: 'persian',
    lv: 'latvian', bn: 'bengali', az: 'azerbaijani', sl: 'slovenian', et: 'estonian', eu: 'basque',
    sq: 'albanian', sw: 'swahili', gl: 'galician', tl: 'tagalog',
};

const dash = (s) => (s === '-' ? null : s);
const list = (s) => (s === '-' ? [] : s.split(/\s+/));

export const LANGUAGE_META = {};
for (const line of TABLE.trim().split('\n')) {
    const [code, label, name, flags, voice, whisper, google, locales] = line.split('|').map((s) => s.trim());
    const flagList = list(flags);
    LANGUAGE_META[code] = {
        name,
        label,
        flag: flagList[0] ?? null,
        flags: flagList,
        voice: dash(voice),
        whisper: dash(whisper),
        whisperName: dash(whisper) ? WHISPER_NAMES[whisper] : null,
        google,
        locales: list(locales),
    };
}

export const LANGS = Object.keys(LANGUAGE_META);

/** What a server offers until an admin picks languages (the full list is opt-in). */
export const DEFAULT_LANGS = Object.freeze(['en', 'de', 'es']);

const FLAG_TO_LANG = new Map();
const WHISPER_TO_LANG = new Map();
const LOCALE_TO_LANG = new Map();
for (const code of LANGS) {
    const m = LANGUAGE_META[code];
    for (const f of m.flags) FLAG_TO_LANG.set(f, code);
    // Several languages share a whisper name (pt/pb, zh/zt); pinned below.
    if (m.whisperName && !WHISPER_TO_LANG.has(m.whisperName)) WHISPER_TO_LANG.set(m.whisperName, code);
    for (const l of m.locales) LOCALE_TO_LANG.set(l.toLowerCase(), code);
}
// pb sorts before pt, so pin the neutral ones (pt, zh) explicitly rather than rely on order.
WHISPER_TO_LANG.set('portuguese', 'pt');
WHISPER_TO_LANG.set('chinese', 'zh');
// Extra locale spellings that are not in the table.
for (const [l, c] of [['zh-hk', 'zt'], ['zh-mo', 'zt'], ['zh-hant', 'zt'], ['zh-hans', 'zh'], ['nn', 'nb']]) LOCALE_TO_LANG.set(l, c);

/** Regional pairs LibreTranslate itself treats as one (get_language_with_fallback): R27. */
const VARIANTS = { pt: 'pb', pb: 'pt', zh: 'zt', zt: 'zh' };

/** Most languages one auto-translate reply or one voice caption is translated into. */
export const MAX_TARGETS = 5;

/**
 * Which of the server's languages a detected/spoken code stands for, or null. An exact match wins; otherwise the
 * regional twin counts (detected pt on a server with pb gives pb, zh on a server with zt gives zt).
 */
export function matchServerLang(detected, languages) {
    if (typeof detected !== 'string' || !Array.isArray(languages)) return null;
    if (languages.includes(detected)) return detected;
    const twin = VARIANTS[detected];
    return twin && languages.includes(twin) ? twin : null;
}

/** A code as LibreTranslate reports it ('zh-Hans', 'pt-BR', 'nn') to ours; unknown codes pass through unchanged. */
export function normalizeDetected(code) {
    if (typeof code !== 'string') return code;
    return localeToLang(code) ?? code;
}

/**
 * First detection candidate (best first) that is one of the server's languages and at least `min` sure,
 * as { lang, confidence } with lang being the server's own code; null when none qualifies.
 * Accepts a detect() result ({ lang, confidence, candidates? }); one without candidates counts as its own only candidate.
 */
export function pickServerCandidate(detected, languages, min = 0.5) {
    if (!detected) return null;
    const list = Array.isArray(detected.candidates) && detected.candidates.length ? detected.candidates : [detected];
    for (const c of list) {
        if (!(c?.confidence >= min)) continue;
        const lang = matchServerLang(c.lang, languages);
        if (lang) return { lang, confidence: c.confidence };
    }
    return null;
}

/** Reaction emoji name (the flag character) to a language code, or null. */
export function langForFlag(emojiName) {
    return FLAG_TO_LANG.get(emojiName) ?? null;
}

/** Discord locale ('en-US', 'pt-BR', 'zh-TW', 'no') to a language code: exact locale first, then its base. */
export function localeToLang(discordLocale) {
    if (typeof discordLocale !== 'string') return null;
    const loc = discordLocale.trim().toLowerCase().replace('_', '-');
    if (!loc) return null;
    const exact = LOCALE_TO_LANG.get(loc);
    if (exact) return exact;
    const base = loc.split('-')[0];
    return LANGS.includes(base) ? base : (LOCALE_TO_LANG.get(base) ?? null);
}

/** Whisper's language name ('english', 'german', 'portuguese') to a language code, or null. */
export function langFromWhisperName(name) {
    if (typeof name !== 'string') return null;
    return WHISPER_TO_LANG.get(name.trim().toLowerCase()) ?? null;
}

/** The whisper.cpp language code for a language, or null when whisper cannot pin it (use 'auto'). */
export function whisperCode(code) {
    return LANGUAGE_META[code]?.whisper ?? null;
}

/** The code the Google fallback expects ('pb' to 'pt', 'zt' to 'zh-TW', 'he' to 'iw'); unknown codes pass through. */
export function googleCode(code) {
    return LANGUAGE_META[code]?.google ?? code;
}

/** Google reports its own code for the detected source ('iw', 'zh-CN'); map it back to ours, or null. */
export function langFromGoogleCode(g) {
    if (typeof g !== 'string') return null;
    const k = g.trim().toLowerCase();
    if (k === 'pt') return 'pt';
    if (k === 'he') return 'he';
    return LANGS.find((c) => LANGUAGE_META[c].google.toLowerCase() === k) ?? null;
}

/** The Piper voice that reads a language aloud, or null when it has none. */
export function voiceFor(code) {
    return LANGUAGE_META[code]?.voice ?? null;
}

/** Codes of every language that can be read aloud. */
export function voiceLangs() {
    return LANGS.filter((c) => LANGUAGE_META[c].voice);
}

/** The marker that leads a translated line: the flag, or `Label:` for a language with no flag (Esperanto, Basque, Galician). */
export function lineTag(code) {
    const m = LANGUAGE_META[code];
    if (!m) return `${String(code)}:`;
    return m.flag ?? `${m.label}:`;
}

const NAME_ALIASES = {
    brazilian: "pb", "brazilian portuguese": "pb", "traditional chinese": "zt", "simplified chinese": "zh",
    chinese: "zh", norwegian: "nb", "norwegian bokmal": "nb", "norwegian bokmål": "nb",
    farsi: "fa", filipino: "tl",
};
/** Lower-case and drop accents (NFD, then combining marks), so "francais" finds Français. Applied to input and names alike. */
const fold = (s) => String(s).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const INPUT_INDEX = new Map();
for (const code of LANGS) {
    const m = LANGUAGE_META[code];
    for (const k of [code, m.label, m.name, ...m.locales]) INPUT_INDEX.set(fold(k), code);
}
for (const [k, c] of Object.entries(NAME_ALIASES)) INPUT_INDEX.set(fold(k), c);
for (const k of ["use my discord language", "auto", "discord"]) INPUT_INDEX.set(k, "auto");
// Bare locale spellings such as pt_BR or zh-hk resolve through localeToLang below.

/**
 * What a member typed for /tools translate my-language: a code, an English or native name, a Discord
 * locale or an alias, any case. Returns the language code, "auto" for the Discord language, or null.
 */
export function parseLanguageInput(text) {
    if (typeof text !== "string") return null;
    const k = fold(text.trim().replace(/\s+/g, " "));
    if (!k) return null;
    const hit = INPUT_INDEX.get(k) ?? INPUT_INDEX.get(k.replace("_", "-"));
    if (hit) return hit;
    return localeToLang(k); // a bare locale such as nn (-> nb), pt_BR or zh-hk
}
