/*
 * Voices made from a real person that live in piper_models beside the ordinary ones (their .onnx.json names the person,
 * "certifried".ownerId; legacy.js holds the record with what they allowed). Everybody's voice list used to offer them and
 * only some of the places that speak looked at whose voice it was, so anyone could make such a voice say anything.
 *
 * The rule is pure and lives in policy.js (personalVoiceMaySpeak). This file collects the facts it needs, and admitVoice()
 * is the one gate every speech path goes through:
 *
 *   utils/piper-tts.cjs synthesize()   /tools tts, previews, the stream bot and its alerts
 *   utils/piper-worker.js              the chat reader, knocks, spoken translations
 *   core/dj-manager.cjs                the AI DJ (never such a voice)
 *
 *   mayVoiceSpeak(voice, where) → { ok, personal, ownerId, reason, rules }
 *       where = { place, speakerId, guild, profileOwnerId }: policy.js PLACES, whose words they are, the server or the
 *       owner of the stream bot profile. Without a place such a voice is refused.
 *   canSpeakNow(voice, where) → bool          allowed, and its mark can be added at the moment
 *   admitVoice(voice, where) → { voice, refused, mark }
 *       the voice to use (an ordinary one when refused) and, for a person's voice, mark(file): adds the inaudible mark
 *       the public voice notice promises for every clip. It must succeed before anybody hears the clip.
 *   markedPreview(voice, file) → Buffer       the stored preview clip, marked
 *   offeredVoices(where) / offeredVoiceGroups(where)    what a picker may list
 *   savedVoiceNotice(voice, where) → { kind, title, text } | null    what a settings page says about the voice it has saved
 *   refusalText(reason) → string              the answer to somebody who picks a voice that is not theirs to use
 */
import fs from 'node:fs';
import logger from '../../utils/logger.js';
import { getVoiceInfo, getAvailableVoices, getVoiceOptions } from '../../utils/piper-tts.js';
import { PLACES, personalVoiceMaySpeak } from './policy.js';

export { PLACES };
export const FALLBACK_VOICE = 'ryan';
const MARK_RETRY_MS = 60_000;         // after a clip could not be marked, ordinary voices speak for this long
const USED_EVERY_MS = 60 * 60_000;    // last_used_at (a voice unused for a year is deleted) is written at most this often
const MANAGES_TTL_MS = 60_000;

const voiceClone = async () => (await import('./index.js')).getVoiceClone();
const deps = {
    rules: async (voice) => {
        const vc = await voiceClone();
        return vc?.legacy ? vc.legacy.rulesFor(voice) : null;
    },
    watermark: async (wav, wmId) => {
        const vc = await voiceClone();
        if (!vc?.sidecar) throw new Error('the voice service is not running');
        return vc.sidecar.watermark(wav, wmId);
    },
    noteUse: async (voiceId) => { await (await voiceClone())?.store.updateVoice(voiceId, { last_used_at: 'NOW()' }); },
};
/** Tests: replace the record, the marking or the use note. */
export function _setPersonalVoiceDepsForTests(over) { Object.assign(deps, over); markDownUntil = 0; managesCache.clear(); lastNoted.clear(); previews.clear(); }

let markDownUntil = 0;
const managesCache = new Map();   // `${guildId}:${ownerId}` -> { at, manages }
const lastNoted = new Map();      // voiceId -> when its use was last written down

/** The voice's record: { voiceId, ownerUserId, status, viewerText, iSaid, readerGuilds, wmId }, or null when it has none. */
export async function voiceRules(voice) {
    const ownerId = getVoiceInfo(voice)?.ownerId;
    if (!ownerId) return null;
    try {
        const r = await deps.rules(voice);
        return r && (!r.ownerUserId || String(r.ownerUserId) === String(ownerId)) ? r : null;
    } catch { return null; }
}

/** The person's own servers: they own it or can manage it, or the CertiFried owner added it for this voice (readerGuilds, audited). */
async function ownerManages(guild, ownerId, rules) {
    if (!guild) return false;
    if (String(guild.ownerId || '') === String(ownerId) || (rules?.readerGuilds || []).includes(String(guild.id))) return true;
    const key = `${guild.id}:${ownerId}`;
    const hit = guild.id ? managesCache.get(key) : null;
    if (hit && Date.now() - hit.at < MANAGES_TTL_MS) return hit.manages;
    let manages = false;
    try {
        const m = guild.members?.cache?.get(ownerId) || await guild.members?.fetch?.(ownerId);
        manages = !!m?.permissions?.has?.('ManageGuild');
    } catch { manages = false; }
    if (guild.id) {
        if (managesCache.size > 1000) managesCache.clear();
        managesCache.set(key, { at: Date.now(), manages });
    }
    return manages;
}

export async function mayVoiceSpeak(voice, where = null) {
    const ownerId = getVoiceInfo(voice)?.ownerId || null;
    if (!ownerId) return { ok: true, personal: false, ownerId: null, reason: null, rules: null };
    const rules = await voiceRules(voice);
    const facts = {
        place: where?.place, voiceOwnerId: ownerId, status: rules?.status, speakerId: where?.speakerId,
        profileOwnerId: where?.profileOwnerId, viewerTextAllowed: rules?.viewerText === true,
    };
    let verdict = personalVoiceMaySpeak(facts);
    // Whose server it is may take a request to Discord: asked only when it can change the answer.
    if (!verdict.ok && facts.viewerTextAllowed && where?.place === PLACES.CHAT_READER && await ownerManages(where.guild, ownerId, rules)) {
        verdict = personalVoiceMaySpeak({ ...facts, ownerManagesGuild: true });
    }
    return { ...verdict, personal: true, ownerId, rules };
}

const markProblem = (rules) => {
    if (!rules?.wmId) return 'it has no mark on record';
    return Date.now() < markDownUntil ? 'its hidden mark cannot be added right now' : null;
};

export async function canSpeakNow(voice, where = null) {
    const may = await mayVoiceSpeak(voice, where);
    return may.ok && (!may.personal || !markProblem(may.rules));
}

export async function admitVoice(voice, where = null) {
    const may = await mayVoiceSpeak(voice, where);
    if (!may.personal) return { voice, refused: null, mark: null };
    const refused = may.ok ? markProblem(may.rules) : may.reason;
    if (refused) return { voice: FALLBACK_VOICE, refused, mark: null };
    return { voice, refused: null, mark: async (file) => fs.promises.writeFile(file, await mark(await fs.promises.readFile(file), may.rules)) };
}

async function mark(wav, rules) {
    let out;
    try {
        out = await deps.watermark(wav, rules.wmId);
        if (!Buffer.isBuffer(out) || out.length < 44) throw new Error('no audio came back');
    } catch (err) {
        markDownUntil = Date.now() + MARK_RETRY_MS;
        logger.warn('[VoiceClone] a clip in a personal voice could not be marked, so it is not played', { voiceId: rules.voiceId, error: err?.message });
        throw err;
    }
    if (rules.voiceId && Date.now() - (lastNoted.get(rules.voiceId) || 0) > USED_EVERY_MS) {
        lastNoted.set(rules.voiceId, Date.now());
        deps.noteUse(rules.voiceId).catch((err) => logger.debug(`[VoiceClone] could not note the use of a voice: ${err?.message}`));
    }
    return out;
}

const previews = new Map();   // preview file -> { mtime, wmId, clip }: marked once, not at every click
export async function markedPreview(voice, file) {
    const rules = await voiceRules(voice);
    if (!rules?.wmId) throw new Error('it has no mark on record');
    const mtime = (await fs.promises.stat(file)).mtimeMs;
    const hit = previews.get(file);
    if (hit && hit.mtime === mtime && hit.wmId === rules.wmId) return hit.clip;
    const clip = await mark(await fs.promises.readFile(file), rules);
    if (previews.size > 20) previews.clear();
    previews.set(file, { mtime, wmId: rules.wmId, clip });
    return clip;
}

// ── what people are offered ───────────────────────────────────────────────────────────────────────────────────────────

export async function offeredVoices(where = null) {
    const out = [];
    for (const v of getAvailableVoices({ personal: true })) if (!v.ownerId || (await mayVoiceSpeak(v.name, where)).ok) out.push(v);
    return out;
}

/** The dashboard's grouped options (utils/piper-tts.cjs getVoiceOptions), with `saved` kept visible when it is a voice that is not offered. */
export async function offeredVoiceGroups(where = null, saved = null) {
    const groups = [];
    let listed = false;
    for (const g of getVoiceOptions({ personal: true })) {
        const voices = [];
        for (const v of g.voices) if ((await mayVoiceSpeak(v.value, where)).ok) { voices.push(v); listed ||= v.value === saved; }
        if (voices.length) groups.push({ ...g, voices });
    }
    if (saved && !listed && getVoiceInfo(saved)?.ownerId) {
        groups.unshift({ label: 'Saved now', engine: 'piper', voices: [{ value: saved, label: `${labelOf(saved)} (a member's own voice)` }] });
    }
    return groups;
}

const labelOf = (voice) => String(voice).split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

export const refusalText = (reason) => `That voice was made from a member's own voice, and ${reason || 'it never speaks here'}. Choose another one.`;

export async function savedVoiceNotice(voice, where = null) {
    if (!voice) return null;
    const may = await mayVoiceSpeak(voice, where);
    if (!may.personal || may.ok) return null;
    if (where?.place === PLACES.AI_DJ) {
        return { kind: 'warn', title: 'The saved DJ voice is not used.',
            text: 'It was made from a real person\'s voice, and such a voice never speaks for the DJ. Amy speaks instead. Choose another voice and save.' };
    }
    if (where?.place === PLACES.COMMAND) {
        const reader = (await mayVoiceSpeak(voice, { place: PLACES.CHAT_READER, guild: where.guild })).ok;
        return { kind: 'warn', title: 'The saved voice belongs to a member.',
            text: `Only they can use it with /tools tts. For everyone else Ryan speaks instead. ${reader ? 'The chat reader may still read with it here, because they allowed that. ' : ''}Choose another voice and save.` };
    }
    return { kind: 'warn', title: 'The saved voice is not used for everyone here.',
        text: 'It belongs to a member, who has not allowed it for other people in this server. It reads only their own messages; everyone else is read in the Text to speech default voice, or by Ryan. Choose another voice and save.' };
}

export default { PLACES, FALLBACK_VOICE, mayVoiceSpeak, canSpeakNow, admitVoice, markedPreview, voiceRules, offeredVoices, offeredVoiceGroups, savedVoiceNotice, refusalText };
