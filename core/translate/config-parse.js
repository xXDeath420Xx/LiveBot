/*
 * Pure parsing for translation_config rows. No database import, so tests (and anything that
 * only needs the shape) can load it without MySQL.
 */
import { LANGS, DEFAULT_LANGS } from './langs.js';

export const DEFAULTS = Object.freeze({
    enabled: false,
    languages: Object.freeze([...DEFAULT_LANGS]),
    reactions: true,
    reaction_delete_after_min: 10,
    auto_channels: Object.freeze([]),
    voice_captions: false,
    voice_speak: false,
    voice_speak_language: 'en',
});

/** A JSON column arrives as a string (or already an array); anything else is an empty list. */
function jsonList(v) {
    if (Array.isArray(v)) return v;
    if (typeof v !== 'string' || !v.trim()) return [];
    try {
        const parsed = JSON.parse(v);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function flag(v, fallback) {
    if (v === null || v === undefined) return fallback;
    return v === true || v === 1 || v === '1';
}

/** A fresh, mutable copy of the defaults. */
function freshDefaults() {
    return { ...DEFAULTS, languages: [...DEFAULTS.languages], auto_channels: [] };
}

/** @returns {{enabled:boolean, languages:string[], reactions:boolean, reaction_delete_after_min:number, auto_channels:string[], voice_captions:boolean, voice_speak:boolean, voice_speak_language:string}} */
export function parseConfigRow(row) {
    const out = freshDefaults();
    if (!row) return out;

    out.enabled = flag(row.enabled, out.enabled);
    out.reactions = flag(row.reactions, out.reactions);
    out.voice_captions = flag(row.voice_captions, out.voice_captions);
    out.voice_speak = flag(row.voice_speak, out.voice_speak);

    const langs = [...new Set(jsonList(row.languages).map(String))].filter(l => LANGS.includes(l));
    if (langs.length >= 2) out.languages = langs;

    out.auto_channels = jsonList(row.auto_channels).map(String).filter(Boolean);

    const mins = Number(row.reaction_delete_after_min);
    if (row.reaction_delete_after_min !== null && row.reaction_delete_after_min !== undefined && Number.isFinite(mins)) {
        out.reaction_delete_after_min = Math.min(1440, Math.max(0, Math.trunc(mins)));
    }

    if (LANGS.includes(row.voice_speak_language)) out.voice_speak_language = row.voice_speak_language;
    return out;
}
