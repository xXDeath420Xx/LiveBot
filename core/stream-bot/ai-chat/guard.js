/*
 * Wave E, gap #22: the spoiler and backseat guard (pure decisions plus one model call through the router, local models only).
 *
 * A model is asked only when a cheap look at the line says it might be one: it names a spoiler topic the streamer listed for the
 * game being played, or reads like a reveal ("dies", "the ending", "turns out", "is the killer"), or like instructions ("go left",
 * "you missed", "use the", "behind you"). Everything else costs nothing. Questions ("does he die?") are left to the model, which
 * is told questions are not spoilers.
 *
 *   topicsFor(guard, game)                 → { spoilerTopics: string[], spoilerOn, backseatOn }   (per game, or every game)
 *   cues(text, spoilerTopics)              → { spoiler: bool, backseat: bool }
 *   createGuardCheck({ ask })              → check({ text, game, guard }) → { kind, confidence, reason, asked, cue }
 *     ask: ({ system, user }) → text (the router, local only)
 * Tested in tests/wave-e-guard.test.js with a fake classifier.
 */
import { guardPrompt, parseGuard } from './prompt.js';
import { foldLookalikes } from '../../../services/certifried-bot/filter-addons.js';

const SPOILER_CUES = /\b(dies|died|dead at the end|kills?|killed|is the (?:killer|traitor|villain|final boss|real)|turns? out|the ending|ends? with|at the end|secret (?:ending|boss|area)|true ending|final boss is|betray(?:s|ed)?|plot twist|later (?:you|on)|in the next (?:chapter|area|level)|wait (?:until|till) you (?:see|get)|you(?:'ll| will) (?:find|meet|lose|fight|die)|spoiler)\b/i;
const BACKSEAT_CUES = /\b(go (?:left|right|back|up|down|there|to)|turn (?:left|right|around)|you (?:missed|forgot|should(?:'ve| have)?|need to|have to|gotta|must)|use (?:the|your)|press|hit the|try (?:the|using|to)|don'?t (?:go|use|forget|do)|behind you|wrong way|look (?:up|down|left|right|behind)|jump on|equip|craft|read the|check the|there'?s a .{0,20} (?:behind|over|under))\b/i;
const QUESTION = /\?\s*$/;

const lines = (s) => String(s || '').split(/[\n;]+/).map((x) => x.trim()).filter(Boolean).slice(0, 40);
const fold = (s) => foldLookalikes(String(s || '')).toLowerCase();
const sameGame = (a, b) => fold(a).replace(/[^a-z0-9]+/g, '') === fold(b).replace(/[^a-z0-9]+/g, '');

export function topicsFor(guard, game) {
    const sp = guard.spoilers;
    const g = sp.games.find((x) => game && sameGame(x.game, game));
    const spoilerTopics = [...lines(sp.anyGame), ...lines(g?.topics)];
    const bsGames = guard.backseat.games || [];
    return {
        spoilerTopics,
        spoilerOn: !!sp.on && spoilerTopics.length > 0,
        backseatOn: !!guard.backseat.on && (!bsGames.length || bsGames.some((x) => game && sameGame(x.game, game))),
    };
}

/** Words of four letters or more from the topics: a line naming one of them is worth asking about. */
function topicWords(topics) {
    const out = new Set();
    for (const t of topics) for (const w of fold(t).match(/[a-z0-9]{4,}/g) || []) if (!['about', 'there', 'their', 'which', 'where', 'after', 'before', 'ending', 'thing'].includes(w)) out.add(w);
    return out;
}

export function cues(text, spoilerTopics = []) {
    const s = String(text || '');
    if (s.length < 8 || /^[!/]/.test(s.trim())) return { spoiler: false, backseat: false };
    const f = fold(s);
    const words = topicWords(spoilerTopics);
    const namesTopic = [...words].some((w) => f.includes(w));
    return {
        spoiler: namesTopic || SPOILER_CUES.test(f),
        backseat: BACKSEAT_CUES.test(f) && !(QUESTION.test(s) && !/\byou\b/i.test(s)),
    };
}

export function createGuardCheck({ ask }) {
    return {
        async check({ text, game, guard }) {
            const t = topicsFor(guard, game);
            if (!t.spoilerOn && !t.backseatOn) return { kind: null, asked: false };
            const c = cues(text, t.spoilerTopics);
            const checkSpoiler = t.spoilerOn && c.spoiler;
            const checkBackseat = t.backseatOn && c.backseat;
            if (!checkSpoiler && !checkBackseat) return { kind: null, asked: false, cue: false };
            const reply = await ask(guardPrompt({ game, topics: t.spoilerTopics, checkSpoiler, checkBackseat, text }));
            const v = parseGuard(reply);
            if (!v) return { kind: null, asked: true, cue: true, confidence: 0, reason: 'no verdict' };
            const spoiler = checkSpoiler ? v.spoiler : 0;
            const backseat = checkBackseat ? v.backseat : 0;
            const kind = spoiler >= backseat ? (spoiler > 0 ? 'spoilers' : null) : 'backseat';
            const confidence = Math.max(spoiler, backseat);
            return { kind: confidence >= guard.minConfidence ? kind : null, confidence, reason: v.reason, asked: true, cue: true, best: kind };
        },
    };
}

export default { topicsFor, cues, createGuardCheck };
