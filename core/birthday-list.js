// The /engage birthday list embed: birthdays grouped by month, one tidy line each, split into pages
// that stay inside Discord's embed limits. Pure: no Discord or database imports.

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];

// Discord's limits, with a little headroom.
const FIELD_VALUE_MAX = 1024;
const FIELDS_MAX = 25;
const EMBED_TEXT_MAX = 5800;

/** A display name made safe for Discord markdown (so `ShadowNinja__XD` is not underlined). */
export function escapeName(name, max = 80) {
    return String(name ?? 'Unknown member').slice(0, max).replace(/([\\*_~`|[\]])/g, '\\$1').replace(/@/g, '@\u200b');
}

/** "Pacific Time" for an IANA zone, the setting itself for a legacy "UTC±H" one. */
export function zoneLabel(zone) {
    try {
        const part = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longGeneric' })
            .formatToParts(new Date()).find(p => p.type === 'timeZoneName');
        return part?.value || zone;
    } catch {
        return zone;
    }
}

function whenText(daysUntil) {
    if (daysUntil === 0) return '🎉 **today**';
    if (daysUntil === 1) return 'tomorrow';
    return `in ${daysUntil} days`;
}

/**
 * One line for a birthday: `03` **Name** · turning 23 · in 5 days. The birth year itself is never
 * shown (only the age), the way Birthday Bot showed it.
 */
export function birthdayLine(b, name) {
    const day = String(b.day).padStart(2, '0');
    const age = b.turningAge ? ` · turning ${b.turningAge}` : '';
    return `\`${day}\` **${escapeName(name)}**${age} · ${whenText(b.daysUntil)}`;
}

/**
 * The pages (embed data objects) for a list of upcoming birthdays, sorted soonest first.
 * @param {object} o
 * @param {Array<{userId, month, day, turningAge, daysUntil}>} o.birthdays - getUpcomingBirthdays output
 * @param {(userId: string) => string} o.nameOf - the member's display name
 * @param {number} o.days - how far ahead the list looks
 * @param {{year, month, day}} o.today - the server's local date
 * @param {string} o.guildName
 * @param {string} o.zone - the server's birthday zone
 * @param {number} [o.color]
 * @returns {object[]} embed JSON, at least one
 */
export function birthdayListPages({ birthdays, nameOf, days, today, guildName, zone, color = 0xFF69B4 }) {
    const sorted = [...birthdays].sort((a, b) => a.daysUntil - b.daysUntil);
    const count = sorted.length;
    const intro = `**${count}** birthday${count === 1 ? '' : 's'} in the next ${days === 1 ? 'day' : `${days} days`} · set yours with \`/engage birthday set\``;
    const footer = { text: `${guildName} · birthdays start at midnight ${zoneLabel(zone)}`.slice(0, 2048) };

    // Group by the calendar month each birthday falls in (this year's or next year's).
    const groups = [];
    for (const b of sorted) {
        const at = new Date(Date.UTC(today.year, today.month - 1, today.day + b.daysUntil));
        const year = at.getUTCFullYear();
        const key = `${year}-${b.month}`;
        let g = groups.at(-1);
        if (!g || g.key !== key) {
            g = { key, title: year === today.year ? MONTHS[b.month - 1] : `${MONTHS[b.month - 1]} ${year}`, lines: [] };
            groups.push(g);
        }
        g.lines.push(birthdayLine(b, nameOf(b.userId)));
    }

    // Fields of at most FIELD_VALUE_MAX characters; a long month continues in a second field.
    const fields = [];
    for (const g of groups) {
        let value = '';
        let part = 0;
        for (const line of g.lines) {
            if (value && value.length + 1 + line.length > FIELD_VALUE_MAX) {
                fields.push({ name: part++ ? `${g.title} (continued)` : g.title, value, inline: false });
                value = '';
            }
            value = value ? `${value}\n${line}` : line;
        }
        if (value) fields.push({ name: part ? `${g.title} (continued)` : g.title, value, inline: false });
    }

    // Pages inside the 25-field and 6000-character limits.
    const pages = [];
    let cur = null;
    const title = '🎂 Upcoming birthdays';
    const base = title.length + intro.length + footer.text.length + 20;
    for (const f of fields) {
        const size = f.name.length + f.value.length;
        if (!cur || cur.fields.length >= FIELDS_MAX || cur.size + size > EMBED_TEXT_MAX) {
            cur = { fields: [], size: base };
            pages.push(cur);
        }
        cur.fields.push(f);
        cur.size += size;
    }
    if (!pages.length) pages.push({ fields: [], size: base });

    return pages.map((p, i) => ({
        color,
        title: pages.length > 1 ? `${title} (${i + 1}/${pages.length})` : title,
        description: i === 0 ? (count ? intro : `No birthdays in the next ${days} days.`) : undefined,
        fields: p.fields,
        footer,
    }));
}
