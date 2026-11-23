/*
 * Stream bot overlays, wave 4b: the settings of two more overlay types (pure). config.js lists the types and calls these from
 * defaultConfig() and withDefaults(); the helpers it passes in (h) are config.js's own clampInt / pick / bool / color / text /
 * cleanBox / textStyle, so the rules match every other type. This file imports nothing from config.js (no import cycle).
 *
 *   leaderboard   Leaderboard: top viewers by points, watch time, messages (top chatters), Bits, Kicks, tips or gifted subs,
 *                 over all time, this stream, this week or this month (a weekly or monthly reset in the streamer's time zone).
 *                 Twitch and Kick only (and the tip services for tips): YouTube activity earns nothing (owner rule).
 *                 Several boards take turns. Drawn by public/js/stream-bot-overlay-ext.js; data from wave4b/leaderboard.js.
 *   widget        Custom widget: the streamer's own HTML, CSS and JavaScript, run only inside a sandboxed frame on an opaque
 *                 origin (wave4b/widgets.js has the frame, its CSP and the threat model). Size limits below.
 *
 * Tested in tests/stream-bot-wave4b.test.js.
 */

export const LB_METRICS = Object.freeze(['points', 'watch', 'messages', 'bits', 'kicks', 'tips', 'gifts']);
export const LB_METRIC_LABEL = Object.freeze({
    points: 'Points (all time)', watch: 'Watch time (all time)', messages: 'Top chatters (messages)', bits: 'Bits cheered (Twitch)',
    kicks: 'Kicks sent (Kick)', tips: 'Tips (your tip services)', gifts: 'Gifted subs (Twitch and Kick)',
});
/** Points and watch time are running totals kept on the viewer records, so they are always all time. */
export const LB_ALL_TIME_ONLY = Object.freeze(['points', 'watch']);
export const LB_PERIODS = Object.freeze(['all', 'stream', 'week', 'month']);
export const LB_PERIOD_LABEL = Object.freeze({ all: 'All time', stream: 'This stream', week: 'This week (from Monday)', month: 'This month' });
export const LB_LIMITS = Object.freeze({ count: [3, 20], rotateSec: [5, 120], title: 60, hide: 30 });

export const WIDGET_CODE_LIMITS = Object.freeze({ html: 64_000, css: 32_000, js: 64_000, totalBytes: 128 * 1024, fields: 20, fieldValue: 500 });
export const WIDGET_FIELD = /^[a-z][a-z0-9_]{0,31}$/;

export const LEADERBOARD_DEFAULTS = () => ({
    position: 'top-right', margin: 48, width: 440, font: 'system', fontSize: 22, textColor: '#ffffff', accentColor: '#b4e04f', plate: 'soft',
    title: 'Leaderboard', metrics: ['points'], period: 'week', timeZone: '', count: 5, rotateSec: 15, showValues: true, hide: '', currency: '',
});

export const WIDGET_DEFAULTS = () => ({
    html: '<div id="last">Waiting for the first event…</div>',
    css: '#last { position: absolute; left: 48px; bottom: 48px; font: 600 40px "Segoe UI", sans-serif; color: #fff; text-shadow: 0 2px 6px #000; }',
    js: "CertiFried.on('event', function (e) {\n  document.getElementById('last').textContent = (e.user ? e.user.name + ': ' : '') + e.text;\n});",
    fields: '', chat: true, events: true, variables: true,
});

/** "name = value" lines → [{ name, value }] (bad names dropped and reported). */
export function parseWidgetFields(value, errors = null) {
    const out = [];
    const lines = Array.isArray(value) ? value.map((x) => (x && typeof x === 'object' ? `${x.name} = ${x.value ?? ''}` : String(x))) : String(value ?? '').split(/\r?\n/);
    for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const i = line.indexOf('=');
        const name = (i < 0 ? line : line.slice(0, i)).trim().toLowerCase();
        const v = i < 0 ? '' : line.slice(i + 1).trim();
        if (!WIDGET_FIELD.test(name)) { errors?.push(`Custom widget: "${name.slice(0, 32)}" is not a field name (a letter, then letters, numbers or _).`); continue; }
        if (out.some((f) => f.name === name)) continue;
        out.push({ name, value: v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, WIDGET_CODE_LIMITS.fieldValue) });
    }
    if (out.length > WIDGET_CODE_LIMITS.fields) errors?.push(`Custom widget: at most ${WIDGET_CODE_LIMITS.fields} fields.`);
    return out.slice(0, WIDGET_CODE_LIMITS.fields);
}

const CODE_JUNK = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const code = (v, max) => String(v ?? '').replace(CODE_JUNK, '').slice(0, max + 1);

/** Total UTF-8 size of the code a widget stores. */
export const widgetBytes = (c) => Buffer.byteLength(String(c?.html || ''), 'utf8') + Buffer.byteLength(String(c?.css || ''), 'utf8') + Buffer.byteLength(String(c?.js || ''), 'utf8');

export function cleanLeaderboard(r, d, h, errors) {
    let metrics = Array.isArray(r.metrics) ? LB_METRICS.filter((m) => r.metrics.includes(m)) : (typeof r.metrics === 'string' && LB_METRICS.includes(r.metrics) ? [r.metrics] : d.metrics);
    if (Array.isArray(r.metrics) && !metrics.length) { errors?.push('Leaderboard: tick at least one board.'); metrics = d.metrics; }
    let tz = h.text(r.timeZone, 64).trim();
    if (tz) { try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); } catch { errors?.push(`Leaderboard: "${tz.slice(0, 40)}" is not a time zone, such as Europe/London or America/Chicago.`); tz = ''; } }
    const cur = h.text(r.currency, 12).trim().toUpperCase();
    if (cur && !/^[A-Z]{3}$/.test(cur)) errors?.push('Leaderboard: the currency is a three-letter code such as USD, or empty.');
    return {
        ...h.cleanBox(r, d), ...h.textStyle(r, d),
        width: h.clampInt(r.width, [160, 1920], d.width), accentColor: h.color(r.accentColor, d.accentColor),
        title: h.text(r.title, LB_LIMITS.title, d.title).trim(), metrics, period: h.pick(r.period, LB_PERIODS, d.period), timeZone: tz,
        count: h.clampInt(r.count, LB_LIMITS.count, d.count), rotateSec: h.clampInt(r.rotateSec, LB_LIMITS.rotateSec, d.rotateSec),
        showValues: h.bool(r.showValues, d.showValues),
        hide: h.text(r.hide, 600).split(/[\s,]+/).map((x) => x.replace(/^@/, '').toLowerCase()).filter((x) => /^[a-z0-9_]{1,25}$/.test(x)).slice(0, LB_LIMITS.hide).join(', '),
        currency: /^[A-Z]{3}$/.test(cur) ? cur : '',
    };
}

export function cleanWidget(r, d, h, errors) {
    const L = WIDGET_CODE_LIMITS;
    const out = {
        html: code(r.html ?? d.html, L.html), css: code(r.css ?? d.css, L.css), js: code(r.js ?? d.js, L.js),
        fields: '', chat: h.bool(r.chat, d.chat), events: h.bool(r.events, d.events), variables: h.bool(r.variables, d.variables),
    };
    for (const k of ['html', 'css', 'js']) {
        if (out[k].length > L[k]) { errors?.push(`Custom widget: the ${k.toUpperCase()} is longer than ${L[k].toLocaleString('en-US')} characters.`); out[k] = out[k].slice(0, L[k]); }
    }
    if (widgetBytes(out) > L.totalBytes) errors?.push(`Custom widget: HTML, CSS and JavaScript together are over ${L.totalBytes / 1024} KB.`);
    out.fields = parseWidgetFields(r.fields ?? d.fields, errors).map((f) => `${f.name} = ${f.value}`).join('\n');
    return out;
}

export default {
    LB_METRICS, LB_METRIC_LABEL, LB_ALL_TIME_ONLY, LB_PERIODS, LB_PERIOD_LABEL, LB_LIMITS, WIDGET_CODE_LIMITS, WIDGET_FIELD,
    LEADERBOARD_DEFAULTS, WIDGET_DEFAULTS, parseWidgetFields, widgetBytes, cleanLeaderboard, cleanWidget,
};
