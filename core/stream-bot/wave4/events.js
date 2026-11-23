/*
 * Stream bot wave 4: the new triggers (registered through events.js registerEventType; raised here with ingest.internal).
 *
 *   schedule.cron      On a schedule (Streamer.bot 1.1 Cron, Firebot scheduled effect lists). trigger_config:
 *                      { cron, zone, onlyLive }. The scheduler raises one event per distinct schedule each minute it is due;
 *                      the event carries the schedule's key (cron|zone|live), so only automations with that schedule match.
 *   countdown.ended    A countdown on stream reached zero (overlay.countdown)
 *   wheel.landed       The wheel on stream stopped (overlay.wheel): {message} and {args.result} are the segment it landed on
 *   variable.expired   A value set with "Set a value that expires" ran out (Firebot "Custom variable expired")
 *   group.added / group.removed   A viewer was put in or taken out of one of your groups (Streamer.bot "User group")
 *
 * None of these is written to the event log except the group changes (they say who changed and are useful history).
 * Tested in tests/stream-bot-wave4.test.js.
 */
import { parseCron, describeCron, validTimeZone } from './cron.js';

const s = (o) => Object.freeze(o);
const SAMPLE_USER = { id: '100000001', login: 'maplefan_88', name: 'MapleFan_88', roles: ['subscriber'] };

/** The key one schedule's events carry: the same schedule in two automations fires once and both match. */
export function scheduleKey(cfg = {}) {
    const p = parseCron(cfg.cron);
    if (!p.ok) return null;
    const tz = validTimeZone(cfg.zone) ? String(cfg.zone || '') : '';
    return `${p.value.text}|${tz}|${cfg.onlyLive === 'yes' ? 'live' : 'any'}`;
}

/** registerTriggerOption('cron') and ('zone'): only the schedule trigger has these keys; a bad value is refused at save. */
export function validateCronOption(v, err) {
    if (v == null || v === '') return null;
    const p = parseCron(v);
    if (!p.ok) { err(`On a schedule: ${p.error}`); return null; }
    return p.value.text;
}
export function validateZoneOption(v, err) {
    const tz = String(v ?? '').trim();
    if (!tz) return null;
    if (!validTimeZone(tz)) { err(`On a schedule: "${tz.slice(0, 40)}" is not a time zone, such as Europe/London or America/Chicago.`); return null; }
    return tz.slice(0, 64);
}

export const WAVE4_EVENT_TYPES = [
    { type: 'schedule.cron', label: 'On a schedule (time of day, day of the week)', group: 'Time', platforms: ['bot'], fields: [],
        config: [
            { name: 'cron', kind: 'text', label: 'Schedule: minute hour day month weekday, such as 0 20 * * 1-5 (20:00 on weekdays) or */30 * * * * (every 30 minutes)', default: '0 20 * * *' },
            { name: 'zone', kind: 'text', label: 'Time zone, such as Europe/London (empty: the server\'s, UTC)', default: '' },
            { name: 'onlyLive', kind: 'select', label: 'Only while you are live', options: ['no', 'yes'], default: 'no' },
        ],
        sample: s({ message: 'Scheduled run', metadata: { schedule: '0 20 * * *', key: 'test' } }),
        match: (cfg, ev) => !!ev.test || (!!ev.metadata?.key && scheduleKey(cfg) === ev.metadata.key) },
    { type: 'countdown.ended', label: 'Countdown on stream reached zero', group: 'Overlay', platforms: ['bot'], fields: ['message'],
        config: [{ name: 'name', kind: 'text', label: 'Only this countdown (its name; empty: any)', default: '' }],
        sample: s({ message: 'Break', metadata: { name: 'break' } }),
        match: (cfg, ev) => !!ev.test || !cfg.name || String(cfg.name).trim().toLowerCase() === String(ev.metadata?.name || '').toLowerCase() },
    { type: 'wheel.landed', label: 'Wheel on stream stopped', group: 'Overlay', platforms: ['bot'], fields: ['user', 'message'],
        config: [{ name: 'name', kind: 'text', label: 'Only this wheel (its name; empty: any)', default: '' }],
        sample: s({ user: SAMPLE_USER, message: 'Play a horror game', metadata: { name: 'challenge', index: 2, result: 'Play a horror game' } }),
        match: (cfg, ev) => !!ev.test || !cfg.name || String(cfg.name).trim().toLowerCase() === String(ev.metadata?.name || '').toLowerCase() },
    { type: 'variable.expired', label: 'A value that expires ran out', group: 'Variables', platforms: ['bot'], fields: ['message'],
        config: [{ name: 'key', kind: 'text', label: 'Only this name (empty: any)', default: '' }],
        sample: s({ message: 'shield_on', metadata: { key: 'shield_on', scope: 'channel', value: 'yes' } }),
        match: (cfg, ev) => !!ev.test || !cfg.key || String(cfg.key).trim().toLowerCase() === String(ev.metadata?.key || '').toLowerCase() },
    { type: 'group.added', label: 'Viewer put in a group', group: 'Viewers', platforms: ['twitch', 'kick', 'youtube'], fields: ['user', 'message'],
        config: [{ name: 'group', kind: 'text', label: 'Only this group (empty: any)', default: '' }],
        sample: s({ user: SAMPLE_USER, message: 'Regulars', metadata: { group: 'regulars' } }),
        match: (cfg, ev) => !!ev.test || !cfg.group || String(cfg.group).trim().toLowerCase() === String(ev.metadata?.group || '').toLowerCase() },
    { type: 'group.removed', label: 'Viewer taken out of a group', group: 'Viewers', platforms: ['twitch', 'kick', 'youtube'], fields: ['user', 'message'],
        config: [{ name: 'group', kind: 'text', label: 'Only this group (empty: any)', default: '' }],
        sample: s({ user: SAMPLE_USER, message: 'Regulars', metadata: { group: 'regulars' } }),
        match: (cfg, ev) => !!ev.test || !cfg.group || String(cfg.group).trim().toLowerCase() === String(ev.metadata?.group || '').toLowerCase() },
];
export const WAVE4_INTERNAL = Object.freeze(['schedule.cron', 'countdown.ended', 'wheel.landed', 'variable.expired', 'group.added', 'group.removed']);
export const WAVE4_UNSTORED = Object.freeze(['schedule.cron', 'countdown.ended', 'wheel.landed', 'variable.expired']);

/** A bot event (platform 'bot', or the viewer's platform for group changes). */
export function botEvent(type, { user = null, platform = 'bot', channelId = null, message = null, metadata = {}, now = Date.now() } = {}) {
    return { platform, type, channelId, user, amount: null, currency: null, message: message == null ? null : String(message).slice(0, 500),
        metadata, raw: null, occurredAt: new Date(now), dedupeKey: null, internal: true };
}

export function describeWave4(ev) {
    const m = ev.metadata || {};
    switch (ev.type) {
        case 'schedule.cron': return `Schedule: ${describeCron(m.schedule) || m.schedule || 'due'}`;
        case 'countdown.ended': return `Countdown ${m.name || ''} reached zero`.replace('  ', ' ');
        case 'wheel.landed': return `The wheel landed on ${String(ev.message || '').slice(0, 80)}`;
        case 'variable.expired': return `${m.key || 'A value'} ran out`;
        case 'group.added': return `${ev.user?.name || 'Someone'} was put in ${ev.message || 'a group'}`;
        case 'group.removed': return `${ev.user?.name || 'Someone'} was taken out of ${ev.message || 'a group'}`;
        default: return null;
    }
}

export default { WAVE4_EVENT_TYPES, WAVE4_INTERNAL, WAVE4_UNSTORED, scheduleKey, botEvent, describeWave4 };
