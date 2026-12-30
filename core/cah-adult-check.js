/*
 * Can a card deck from another site be dealt in a game without the NSFW option? Pure, no database.
 *
 * The sites those decks come from do not say: nearly all 5,194 were marked clean, and nine in ten were not. So such a deck
 * counts as adult unless its cards were checked and found clean (core/cah-deck-importer.js, migration 626). The check reads
 * every card: one word about sex, one curse, slur, hard drug, or joke about abuse, suicide or genocide makes the deck adult.
 * It knows English only, so a deck in another language, or one with too few words to tell, stays adult.
 *
 * A wrong "adult" costs the host one tick ("Allow NSFW packs"). A wrong "clean" deals explicit cards in a server that
 * switched them off, so when in doubt a word belongs on the list.
 */

// Matched at the start of a word, so "fuck" also finds "fucking". `!` in front: only that exact word (or its plural).
const WORDS = `
fuck fuk fck motherf shit bullsh piss cunt twat bitch bastard asshole arsehole !ass !asses !arse dumbass jackass badass
douch wank tosser bollock slut whore hooker prostitut !pimp !pimps pimped pimping skank !thot !thots milf dilf gilf
sex !sext sexting orgasm orgy orgies porn hentai erotic fetish kink bdsm bondage dominatrix masturbat jerk(?:ing|ed|s)?\\W?off jack(?:ing|ed|s)?\\W?off !fap fapp
penis penile vagina vulva clit labia !cock !cocks cocksuck !cum cums cumming cumshot precum semen sperm jizz splooge ejacul boner erect !dick !dicks dickhead schlong schmeat girth dildo vibrat
butt\\W?plug butthole !anal anally anus rectal rectum !tit !tits titties titty boob nipple breast !butt !butts pubic pubes genital testic scrot foreskin circumcis
ball\\W?sack !balls !taint !taints queef blow\\W?job hand\\W?job rim\\W?job hand\\W?jobs foot\\W?job deepthroat fellat cunniling sodom pegging fist(?:ing|ed) gangbang threesome bukkake creampie
condom viagra lube lubricant horny gyatt aroused arousal foreplay fornicat intercourse prostate g\\W?spot strip\\W?club stripper lap\\W?dance escort\\W?(?:service|agenc) nude nudity naked topless
rape rapist raping molest pedo paedo incest necrophil bestial zoophil grope groping
herpes gonorrh chlamyd syphil !hiv !aids !std !stds abortion miscarriage stillb feces faeces enema
nigg faggot !fag !fags tranny dyke retard !spic !spics chink gook kike wetback !coon !coons !homo !homos
holocaust auschwitz nazi hitler genocide !kkk klan lynch slavery slave jihad terrorist !isis
suicid kill\\W?(?:myself|yourself|himself|herself) hang(?:ing)?\\W?(?:myself|yourself) self\\W?harm dead\\W?bab(?:y|ies) school\\W?shoot(?:er|ing)
cocaine heroin !meth !crack crackhead !weed marijuana cannabis !bong !stoned ketamine lsd ecstasy overdos roofie roofied
`.trim().split(/\s+/);
const ADULT = new RegExp(`(?<![a-z])(?:${WORDS.map((w) => (w.startsWith('!') ? `${w.slice(1)}(?![a-z])` : w)).join('|')})`, 'i');
// Letters replaced to get past a filter: f*ck, sh!t, b1tch, c#nt.
const DISGUISED = /(?<![a-z])(?:f[^a-z\s]{1,3}c?k|sh[^a-z\s]{1,2}t|b[^a-z\s]{1}tch|c[^a-z\s]{1,2}nt|d[^a-z\s]{1}ck|p[^a-z\s]{1,2}ssy|a[^a-z\s]{2}hole)/i;

const COMMON = new Set(('the a an and or but if of to in on at by for with about from is are was were be been being have has had do does did will would '
    + 'could should can this that these those i you he she it we they my your his her its our their me him us them what which who how when where why '
    + 'all any some no not only own so than too very just also as up down out over under again more most into through during before after while').split(' '));
const MIN_WORDS = 40;
const ENGLISH_SHARE = 0.2;   // of all words; ordinary English cards have 0.25 to 0.5

/** The first adult word in a text, or null. */
export function adultWord(text) {
    const t = String(text ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    return (ADULT.exec(t) || DISGUISED.exec(t))?.[0] ?? null;
}

/** Could the check read these texts at all: enough words, and English? */
export function readable(texts) {
    let words = 0, common = 0;
    for (const t of texts) for (const w of String(t ?? '').toLowerCase().match(/[a-z']+/g) || []) { words++; if (COMMON.has(w)) common++; }
    return words >= MIN_WORDS && common / words >= ENGLISH_SHARE;
}

/** Should this deck count as adult? `texts` are its name, description and every card. */
export function looksAdult(texts) {
    return !readable(texts) || texts.some((t) => adultWord(t) !== null);
}
