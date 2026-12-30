/*
 * Event sign-ups and reminders page: Discord server events that the bot makes again and again, as /schedule discord recurring-add, -pause
 * and -remove (core/event-reminder-manager.js). Works at the bot, because its job makes the next events there.
 */
import * as E from '../event-reminder-manager.js';
import { describeRule, parseRule } from '../recurrence-rule.js';
import { getGuildTimezone, getLocalDateParts, isIanaTimezone } from '../../utils/guild-timezone.js';
import { count, no, yes } from './words.js';

const GONE = 'That event is not on the list any more. Reload the page.';
const pad = (x) => String(x).padStart(2, '0');
/** A moment as "2027-01-08 20:00" on the clock of a time zone. */
function clockTime(ms, tz) {
    const p = getLocalDateParts(new Date(ms), tz);
    return `${p.year}-${pad(p.month + 1)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}
const template = async (guildId, id) => (await E.listTemplates(guildId)).find((t) => String(t.id) === String(id));

async function turn(guildId, id, active) {
    const t = await template(guildId, id);
    return t && await E.setTemplateActive(guildId, t.id, active) ? yes(active ? 'It repeats again. The next event is made within a minute, unless one is planned already.' : 'Paused. The event that is planned in Discord already stays.',
        `${active ? 'Started' : 'Stopped'} the repeating event "${t.template_name}"`) : no(GONE);
}

export default {
    inBot: true,
    async rows({ guildId }) {
        return (await E.listTemplates(guildId)).map((t) => {
            const rule = parseRule(t.recurrence_rule), on = Number(t.active) === 1, next = new Date(t.next_scheduled).getTime();
            return {
                id: t.id, name: t.template_name, state: !on ? ['Paused', ''] : t.last_error ? ['Not working', 'warn'] : ['Repeats', 'ok'],
                facts: [rule ? describeRule(rule) : 'How it repeats cannot be read', t.channel_id ? ['In ', { channel: t.channel_id }] : t.location || null, count(t.duration_minutes || 60, 'minute', 'minutes'),
                    t.last_created_event_id ? [next > Date.now() ? 'Next ' : 'Last one ', { at: next }] : null, t.last_error ? `What went wrong last: ${t.last_error}` : null],
                can: [on ? 'pause' : 'resume', 'remove'],
                values: {},
            };
        });
    },
    async start({ guildId }) {
        const zone = await getGuildTimezone(guildId);
        return { timezone: isIanaTimezone(zone) ? zone : 'UTC' };
    },
    async add({ guild, user }, v) {
        const [freq, interval] = v.repeat.split(':');
        const r = await E.addRepeating({
            guild, userId: user.id, name: v.name, description: v.description, freq, interval: Number(interval), tz: v.timezone, start: clockTime(v.start_at, v.timezone),
            channel: v.place === 'channel' ? guild.channels.cache.get(v.channel_id) ?? null : null, location: v.place === 'elsewhere' ? v.location : null, durationMinutes: v.duration_minutes,
        });
        return r.ok ? yes(`${describeRule(r.rule)}. The first event is in the server's events now.`, `Added the repeating event "${v.name}"`) : r;
    },
    async remove({ guild }, id) {
        const r = await E.removeTemplate(guild, Number(id));
        return r.removed ? yes('Removed. The event that is planned in Discord already stays.', `Removed the repeating event "${r.template.template_name}"`) : no(GONE);
    },
    actions: { pause: ({ guildId }, id) => turn(guildId, id, false), resume: ({ guildId }, id) => turn(guildId, id, true) },
};
