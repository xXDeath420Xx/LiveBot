import { EmbedBuilder } from 'discord.js';
import axios from 'axios';
import { themeColor } from '../../core/guild-theme.js';
import { resolveZone } from '../../core/timezone-manager.js';
import { zonedTimeToUtc } from '../../core/scheduled-announcements-manager.js';
import { getLocalDateParts } from '../../utils/guild-timezone.js';

function getUnitConversions(type) {
    const conversions = {
        length: {
            mm: { symbol: 'millimeters', toBase: 0.001 },
            cm: { symbol: 'centimeters', toBase: 0.01 },
            m: { symbol: 'meters', toBase: 1 },
            km: { symbol: 'kilometers', toBase: 1000 },
            inch: { symbol: 'inches', toBase: 0.0254 },
            ft: { symbol: 'feet', toBase: 0.3048 },
            yard: { symbol: 'yards', toBase: 0.9144 },
            mile: { symbol: 'miles', toBase: 1609.34 }
        },
        weight: {
            mg: { symbol: 'milligrams', toBase: 0.000001 },
            g: { symbol: 'grams', toBase: 0.001 },
            kg: { symbol: 'kilograms', toBase: 1 },
            ton: { symbol: 'metric tons', toBase: 1000 },
            oz: { symbol: 'ounces', toBase: 0.0283495 },
            lb: { symbol: 'pounds', toBase: 0.453592 },
            stone: { symbol: 'stones', toBase: 6.35029 }
        },
        // Temperature scales are offset, not just scaled, so they convert through
        // kelvin with functions instead of a single multiplier.
        temperature: {
            c: { symbol: '\u00b0C', toBase: c => c + 273.15, fromBase: k => k - 273.15 },
            f: { symbol: '\u00b0F', toBase: f => (f - 32) * 5 / 9 + 273.15, fromBase: k => (k - 273.15) * 9 / 5 + 32 },
            k: { symbol: 'K', toBase: k => k, fromBase: k => k }
        },
        volume: {
            ml: { symbol: 'milliliters', toBase: 0.001 },
            l: { symbol: 'liters', toBase: 1 },
            gal: { symbol: 'gallons (US)', toBase: 3.78541 },
            qt: { symbol: 'quarts (US)', toBase: 0.946353 },
            pt: { symbol: 'pints (US)', toBase: 0.473176 },
            cup: { symbol: 'cups (US)', toBase: 0.236588 },
            floz: { symbol: 'fluid ounces (US)', toBase: 0.0295735 },
            tbsp: { symbol: 'tablespoons', toBase: 0.0147868 },
            tsp: { symbol: 'teaspoons', toBase: 0.00492892 }
        },
        area: {
            sqmm: { symbol: 'square millimeters', toBase: 0.000001 },
            sqcm: { symbol: 'square centimeters', toBase: 0.0001 },
            sqm: { symbol: 'square meters', toBase: 1 },
            sqkm: { symbol: 'square kilometers', toBase: 1000000 },
            sqin: { symbol: 'square inches', toBase: 0.00064516 },
            sqft: { symbol: 'square feet', toBase: 0.092903 },
            sqyd: { symbol: 'square yards', toBase: 0.836127 },
            acre: { symbol: 'acres', toBase: 4046.86 },
            sqmi: { symbol: 'square miles', toBase: 2589988 },
            hectare: { symbol: 'hectares', toBase: 10000 }
        },
        speed: {
            mps: { symbol: 'm/s', toBase: 1 },
            kph: { symbol: 'km/h', toBase: 0.277778 },
            mph: { symbol: 'mph', toBase: 0.44704 },
            knot: { symbol: 'knots', toBase: 0.514444 },
            fps: { symbol: 'ft/s', toBase: 0.3048 }
        },
        data: {
            bit: { symbol: 'bits', toBase: 1 },
            byte: { symbol: 'bytes', toBase: 8 },
            kb: { symbol: 'kilobytes', toBase: 8000 },
            mb: { symbol: 'megabytes', toBase: 8000000 },
            gb: { symbol: 'gigabytes', toBase: 8000000000 },
            tb: { symbol: 'terabytes', toBase: 8000000000000 },
            kib: { symbol: 'kibibytes', toBase: 8192 },
            mib: { symbol: 'mebibytes', toBase: 8388608 },
            gib: { symbol: 'gibibytes', toBase: 8589934592 },
            tib: { symbol: 'tebibytes', toBase: 8796093022208 }
        },
        time: {
            ms: { symbol: 'milliseconds', toBase: 0.001 },
            s: { symbol: 'seconds', toBase: 1 },
            min: { symbol: 'minutes', toBase: 60 },
            hr: { symbol: 'hours', toBase: 3600 },
            day: { symbol: 'days', toBase: 86400 },
            week: { symbol: 'weeks', toBase: 604800 },
            month: { symbol: 'months (30 days)', toBase: 2592000 },
            year: { symbol: 'years (365 days)', toBase: 31536000 }
        }
    };
    return conversions[type] || {};
}

const TEMPERATURE_FORMULAS = {
    'f>c': '\u00b0C = (\u00b0F \u2212 32) \u00d7 5/9',
    'c>f': '\u00b0F = \u00b0C \u00d7 9/5 + 32',
    'c>k': 'K = \u00b0C + 273.15',
    'k>c': '\u00b0C = K \u2212 273.15',
    'f>k': 'K = (\u00b0F \u2212 32) \u00d7 5/9 + 273.15',
    'k>f': '\u00b0F = (K \u2212 273.15) \u00d7 9/5 + 32'
};

const TEMPERATURE_ALIASES = {
    celsius: 'c', centigrade: 'c', fahrenheit: 'f', kelvin: 'k'
};

// Accept "\u00b0F", "F", "fahrenheit" etc. for temperature; other types keep exact keys.
function normalizeUnit(type, unit) {
    let u = unit.trim().toLowerCase();
    if (type === 'temperature') {
        u = u.replace(/[\u00b0\u00ba\s]/g, '').replace(/^deg(rees?)?/, '');
        u = TEMPERATURE_ALIASES[u] || u;
    }
    return u;
}

function formatNumber(num) {
    if (Math.abs(num) < 0.01 && num !== 0) return num.toExponential(4);
    if (Math.abs(num) > 1000000) return num.toExponential(4);
    return num.toLocaleString('en-US', { maximumFractionDigits: 6 });
}

function formatCurrency(num) {
    return num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function capitalizeFirst(str) {
    return str.charAt(0).toUpperCase() + str.slice(1);
}

function getValidDigits(base) {
    if (base <= 10) return `0-${base - 1}`;
    return `0-9, A-${String.fromCharCode(65 + base - 11)}`;
}

export async function handleUnitConversion(interaction) {
    const type = interaction.options.getString('type');
    const value = interaction.options.getNumber('value');
    const from = normalizeUnit(type, interaction.options.getString('from'));
    const to = normalizeUnit(type, interaction.options.getString('to'));

    const conversions = getUnitConversions(type);

    if (!conversions[from] || !conversions[to]) {
        const validUnits = Object.keys(conversions).join(', ');
        return interaction.reply({
            content: `\u274c Invalid units for ${type} conversion.\n\n**Valid units:** ${validUnits}`,
            ephemeral: true
        });
    }

    const convert = v => typeof conversions[from].toBase === 'function'
        ? conversions[to].fromBase(conversions[from].toBase(v))
        : v * conversions[from].toBase / conversions[to].toBase;
    const result = convert(value);
    const formula = type === 'temperature'
        ? TEMPERATURE_FORMULAS[`${from}>${to}`] || `${conversions[from].symbol} = ${conversions[to].symbol}`
        : `1 ${conversions[from].symbol} = ${formatNumber(convert(1))} ${conversions[to].symbol}`;

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setTitle(`\ud83d\udd04 ${capitalizeFirst(type)} Conversion`)
        .addFields(
            { name: '\ud83d\udce5 Input', value: `${value} ${conversions[from].symbol}`, inline: true },
            { name: '\ud83d\udce4 Output', value: `${formatNumber(result)} ${conversions[to].symbol}`, inline: true },
            { name: '\ud83d\udcca Formula', value: formula, inline: false }
        )
        .setFooter({ text: 'Conversion calculations are approximate' })
        .setTimestamp();

    return interaction.reply({ embeds: [embed] });
}

export async function handleCurrencyConversion(interaction) {
    await interaction.deferReply();

    const amount = interaction.options.getNumber('amount');
    const from = interaction.options.getString('from').toUpperCase();
    const to = interaction.options.getString('to').toUpperCase();

    try {
        const url = `https://api.exchangerate-api.com/v4/latest/${from}`;
        const response = await axios.get(url, { timeout: 10000 });

        if (!response.data.rates[to]) {
            return interaction.editReply({
                content: `\u274c Invalid currency code: ${to}\n\n**Tip:** Use standard 3-letter codes like USD, EUR, GBP, JPY, etc.`
            });
        }

        const rate = response.data.rates[to];
        const result = amount * rate;

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'success'))
            .setTitle('\ud83d\udcb1 Currency Conversion')
            .addFields(
                { name: '\ud83d\udcb5 From', value: `${formatCurrency(amount)} ${from}`, inline: true },
                { name: '\ud83d\udcb4 To', value: `${formatCurrency(result)} ${to}`, inline: true },
                { name: '\ud83d\udcca Exchange Rate', value: `1 ${from} = ${formatNumber(rate)} ${to}`, inline: false },
                { name: '\ud83d\udd50 Last Updated', value: new Date(response.data.date).toLocaleDateString(), inline: true }
            )
            .setFooter({ text: 'Exchange rates update daily \u2022 Powered by ExchangeRate-API' })
            .setTimestamp();

        return interaction.editReply({ embeds: [embed] });
    } catch (error) {
        console.error('[Currency Conversion Error]', error);
        if (error.response?.status === 404) {
            return interaction.editReply({
                content: `\u274c Invalid currency code: ${from}\n\n**Tip:** Use standard 3-letter codes like USD, EUR, GBP, JPY, etc.`
            });
        }
        return interaction.editReply({
            content: '\u274c Failed to fetch exchange rates. The service may be temporarily unavailable.'
        });
    }
}

/** Minutes a zone is ahead of UTC at that moment, summer time included. */
function offsetMinutes(at, zone) {
    const p = getLocalDateParts(at, zone);
    return Math.round((Date.UTC(p.year, p.month, p.day, p.hour, p.minute) - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
}

/** The zones are those of /timezone (core/timezone-manager.js), so abbreviations work and summer time counts. */
export async function handleTimezoneConversion(interaction) {
    const typed = interaction.options.getString('time');
    const names = [interaction.options.getString('from'), interaction.options.getString('to')];
    const time = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(typed.trim());
    if (!time) {
        return interaction.reply({ content: '\u274c Write the time as HH:MM on the 24-hour clock, for example 09:30 or 23:00.', ephemeral: true });
    }
    const [from, to] = names.map((n) => resolveZone(n) ?? resolveZone(n.trim().replace(/^America\/(?=Honolulu$)/i, 'Pacific/')));
    const unknown = from ? (to ? null : names[1]) : names[0];
    if (unknown) {
        return interaction.reply({
            content: `\u274c No time zone is called "${unknown.slice(0, 60)}". Use a name such as Europe/Berlin or America/New_York, or a short form such as CET, EST or JST.`,
            ephemeral: true, allowedMentions: { parse: [] },
        });
    }

    // That time today, where it was said.
    const today = getLocalDateParts(new Date(), from);
    const at = zonedTimeToUtc(today.year, today.month, today.day, Number(time[1]), Number(time[2]), from);
    const there = getLocalDateParts(at, to);
    const days = Math.round((Date.UTC(there.year, there.month, there.day) - Date.UTC(today.year, today.month, today.day)) / 86_400_000);
    const ahead = (offsetMinutes(at, to) - offsetMinutes(at, from)) / 60;
    const clock = (h, m) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'accent'))
        .setTitle('\ud83c\udf0d Timezone Conversion')
        .addFields(
            { name: `\u23f0 ${from}`, value: clock(Number(time[1]), Number(time[2])), inline: true },
            { name: `\ud83d\udd50 ${to}`, value: `${clock(there.hour, there.minute)}${days ? ` (${days > 0 ? 'the next day' : 'the day before'})` : ''}`, inline: true },
            { name: '\ud83d\udcca Time Difference', value: ahead ? `${Math.abs(ahead)} ${Math.abs(ahead) === 1 ? 'hour' : 'hours'} ${ahead > 0 ? 'ahead' : 'behind'}` : 'None', inline: false }
        )
        .setFooter({ text: 'For today, summer time included' })
        .setTimestamp();

    return interaction.reply({ embeds: [embed] });
}

export async function handleBaseConversion(interaction) {
    const number = interaction.options.getString('number');
    const fromBase = parseInt(interaction.options.getString('from'));
    const toBase = parseInt(interaction.options.getString('to'));

    try {
        const decimal = parseInt(number, fromBase);

        if (isNaN(decimal)) {
            return interaction.reply({
                content: `\u274c Invalid number "${number}" for base ${fromBase}.\n\n**Valid digits for base ${fromBase}:** ${getValidDigits(fromBase)}`,
                ephemeral: true
            });
        }

        const result = decimal.toString(toBase).toUpperCase();
        const baseNames = { 2: 'Binary', 8: 'Octal', 10: 'Decimal', 16: 'Hexadecimal' };

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'danger'))
            .setTitle('\ud83d\udd22 Number Base Conversion')
            .addFields(
                { name: `\ud83d\udce5 ${baseNames[fromBase]} (Base ${fromBase})`, value: `\`${number}\``, inline: true },
                { name: `\ud83d\udce4 ${baseNames[toBase]} (Base ${toBase})`, value: `\`${result}\``, inline: true },
                { name: '\ud83d\udd1f Decimal Value', value: `\`${decimal}\``, inline: false }
            )
            .setFooter({ text: 'All bases converted through decimal intermediate' })
            .setTimestamp();

        if (fromBase !== 2 && toBase !== 2) {
            embed.addFields({
                name: '\ud83d\udcbe Binary Representation',
                value: `\`${decimal.toString(2)}\``,
                inline: false
            });
        }

        return interaction.reply({ embeds: [embed] });
    } catch (error) {
        console.error('[Base Conversion Error]', error);
        return interaction.reply({
            content: '\u274c Failed to convert number. Please check your input.',
            ephemeral: true
        });
    }
}
