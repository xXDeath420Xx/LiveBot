#!/usr/bin/env node
// Builds the Grafana log dashboards (one per app plus an overview) from one template, so they stay alike.
//   node ops/logging/dashboards/generate.mjs <out-dir>
// Grafana loads them read-only from /var/lib/grafana/dashboards/certifried-logs (root-pending/logging.sh copies).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DS = { type: 'loki', uid: 'loki' };

let nextId = 1;
const grid = (x, y, w, h) => ({ x, y, w, h });

function timeseries(title, exprs, pos, { unit = 'short', stack = true, bars = false } = {}) {
    return {
        id: nextId++, type: 'timeseries', title, datasource: DS, gridPos: pos,
        targets: exprs.map(([expr, legend], i) => ({ refId: String.fromCharCode(65 + i), datasource: DS, expr, legendFormat: legend, queryType: 'range' })),
        fieldConfig: {
            defaults: {
                unit,
                custom: { drawStyle: bars ? 'bars' : 'line', fillOpacity: bars ? 80 : 15, lineWidth: 1, stacking: { mode: stack ? 'normal' : 'none' }, showPoints: 'never' },
            },
            overrides: [
                { matcher: { id: 'byName', options: 'error' }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: 'red' } }] },
                { matcher: { id: 'byName', options: 'warn' }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: 'orange' } }] },
            ],
        },
        options: { legend: { displayMode: 'list', placement: 'bottom' }, tooltip: { mode: 'multi' } },
    };
}

function stat(title, expr, pos, { color = 'blue', thresholds = null } = {}) {
    return {
        id: nextId++, type: 'stat', title, datasource: DS, gridPos: pos,
        targets: [{ refId: 'A', datasource: DS, expr, queryType: 'instant' }],
        fieldConfig: {
            defaults: {
                unit: 'short',
                color: thresholds ? { mode: 'thresholds' } : { mode: 'fixed', fixedColor: color },
                thresholds: thresholds || { mode: 'absolute', steps: [{ color, value: null }] },
            },
            overrides: [],
        },
        options: { reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false }, colorMode: 'value', graphMode: 'none', textMode: 'value' },
    };
}

function bargauge(title, expr, legend, pos) {
    return {
        id: nextId++, type: 'bargauge', title, datasource: DS, gridPos: pos,
        targets: [{ refId: 'A', datasource: DS, expr, legendFormat: legend, queryType: 'instant' }],
        fieldConfig: { defaults: { unit: 'short', color: { mode: 'continuous-YlRd' } }, overrides: [] },
        options: { orientation: 'horizontal', displayMode: 'gradient', reduceOptions: { calcs: ['lastNotNull'], values: false }, showUnfilled: true },
    };
}

function logs(title, expr, pos) {
    return {
        id: nextId++, type: 'logs', title, datasource: DS, gridPos: pos,
        targets: [{ refId: 'A', datasource: DS, expr, queryType: 'range', maxLines: 1000 }],
        options: { showTime: true, wrapLogMessage: true, sortOrder: 'Descending', enableLogDetails: true, dedupStrategy: 'none', prettifyLogMessage: false },
    };
}

const searchVar = { type: 'textbox', name: 'search', label: 'Search (regex)', query: '', current: { text: '', value: '' }, hide: 0 };
const labelVar = (name, label, selector, def) => ({
    type: 'query', name, label, datasource: DS, refresh: 2, includeAll: true, multi: true, allValue: '.+',
    query: { label: name, stream: selector, type: 1, refId: `${name}-var` },
    definition: `label_values(${selector}, ${name})`,
    current: def ? { text: [def], value: [def] } : { text: ['All'], value: ['$__all'] },
    sort: 1, hide: 0,
});

function dashboard(uid, title, panels, vars = [], tags = []) {
    return {
        uid, title, tags: ['logs', 'certifried', ...tags], timezone: 'utc', editable: false, graphTooltip: 1,
        schemaVersion: 41, version: 1, refresh: '1m', time: { from: 'now-6h', to: 'now' },
        templating: { list: [...vars, searchVar] }, annotations: { list: [] }, links: [
            { type: 'dashboards', tags: ['logs'], asDropdown: true, title: 'Log dashboards', includeVars: false, keepTime: true },
        ],
        panels,
    };
}

/** A standard app dashboard for a stream selector (without braces content checks). */
function appDashboard(uid, title, sel, { extra = [], vars = [], tags = [] } = {}) {
    nextId = 1;
    const s = `{${sel}}`;
    const se = `{${sel}, level="error"}`;
    const panels = [
        stat('Lines', `sum(count_over_time(${s} [$__range]))`, grid(0, 0, 6, 4)),
        stat('Errors', `sum(count_over_time(${se} [$__range]))`, grid(6, 0, 6, 4), { thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'orange', value: 1 }, { color: 'red', value: 100 }] } }),
        stat('Warnings', `sum(count_over_time({${sel}, level="warn"} [$__range]))`, grid(12, 0, 6, 4), { color: 'orange' }),
        stat('Error share', `sum(count_over_time(${se} [$__range])) / sum(count_over_time(${s} [$__range]))`, grid(18, 0, 6, 4), { color: 'purple' }),
        timeseries('Lines by level', [[`sum by (level) (count_over_time(${s} [$__interval]))`, '{{level}}']], grid(0, 4, 12, 8), { bars: true }),
        timeseries('Errors by app', [[`sum by (app) (count_over_time(${se} [$__interval]))`, '{{app}}']], grid(12, 4, 12, 8), { bars: true }),
        ...extra.map((p) => p()),
        logs('Errors', `${se} |~ "(?i)$search"`, grid(0, 40, 24, 10)),
        logs('All lines', `${s} |~ "(?i)$search"`, grid(0, 50, 24, 14)),
    ];
    return dashboard(uid, title, panels, vars, tags);
}

/** "Logs: trace by id": the lines of one correlation id (cid) in every CertiFried process. */
export function traceDashboard() {
    nextId = 1;
    const sel = '{owner="certifried", job="pm2"} |= `"cid":"$cid"`';
    const cidVar = { type: 'textbox', name: 'cid', label: 'Correlation id (cid)', query: '', current: { text: '', value: '' }, hide: 0 };
    return dashboard('logs-trace', 'Logs: trace by id', [
        stat('Lines with this id', `sum(count_over_time(${sel} [$__range]))`, grid(0, 0, 8, 4)),
        bargauge('Lines by process', `sum by (app) (count_over_time(${sel} [$__range]))`, '{{app}}', grid(8, 0, 16, 4)),
        logs('Trace by id (oldest first: read top to bottom)', `${sel} |~ "(?i)$search"`, grid(0, 4, 24, 20)),
    ].map((p) => (p.type === 'logs' ? { ...p, options: { ...p.options, sortOrder: 'Ascending' } } : p)), [cidVar], ['trace']);
}

export function buildDashboards() {
    const out = [];

    nextId = 1;
    out.push(dashboard('logs-overview', 'Logs: overview', [
        stat('Lines (range)', 'sum(count_over_time({host="server"} [$__range]))', grid(0, 0, 6, 4)),
        stat('Error lines (range)', 'sum(count_over_time({host="server", level="error"} [$__range]))', grid(6, 0, 6, 4), { color: 'red' }),
        stat('nginx 5xx (range)', 'sum(count_over_time({job="nginx", kind="access", status_class="5xx"} [$__range]))', grid(12, 0, 6, 4), { color: 'orange' }),
        stat('pm2 exits (range)', 'sum(count_over_time({job="pm2-daemon"} |= "exited with code" [$__range]))', grid(18, 0, 6, 4), { color: 'purple' }),
        timeseries('Log volume by source', [['sum by (job) (count_over_time({host="server"} [$__interval]))', '{{job}}']], grid(0, 4, 12, 8)),
        timeseries('Errors by app', [['sum by (app) (count_over_time({level="error", job=~"pm2|laravel|windrose"} [$__interval]))', '{{app}}']], grid(12, 4, 12, 8), { bars: true }),
        bargauge('Top apps by errors (range)', 'topk(15, sum by (app) (count_over_time({level="error", app=~".+"} [$__range])))', '{{app}}', grid(0, 12, 12, 9)),
        bargauge('Top units by errors (range)', 'topk(15, sum by (unit) (count_over_time({job="journal", level="error"} [$__range])))', '{{unit}}', grid(12, 12, 12, 9)),
        logs('Recent errors, everywhere', '{host="server", level="error"} |~ "(?i)$search"', grid(0, 21, 24, 14)),
    ], [], ['overview']));

    out.push(appDashboard('logs-certifried', 'Logs: CertiFried apps', 'owner="certifried", job="pm2", app=~"$app"', {
        vars: [labelVar('app', 'App', '{owner="certifried", job="pm2"}', 'CertiFriedUtility')],
        extra: [
            () => timeseries('pm2 restarts (daemon log)', [['sum by (app) (count_over_time({job="pm2-daemon", owner="certifried"} |= "exited with code" | regexp `App \\[(?P<app>[^:\\]]+)` [$__interval]))', '{{app}}']], grid(0, 12, 12, 8), { bars: true }),
            () => logs('pm2 daemon', '{job="pm2-daemon", owner="certifried"}', grid(12, 12, 12, 8)),
        ],
    }));
    out.push(appDashboard('logs-havendock', 'Logs: Havendock', 'owner="death", app=~"havendock-.*"', {
        extra: [() => timeseries('5xx on havendock vhost', [['sum(count_over_time({job="nginx", vhost="havendock", status_class="5xx"} [$__interval]))', '5xx']], grid(0, 12, 24, 8), { bars: true })],
    }));
    out.push(appDashboard('logs-oregon', 'Logs: Oregon Trail', 'app="oregon-trail-activity"'));
    out.push(appDashboard('logs-windrose', 'Logs: Windrose', 'app=~"windrose-.*"', {
        extra: [() => timeseries('Server warnings and errors', [['sum by (level) (count_over_time({app="windrose-server", level=~"warn|error"} [$__interval]))', '{{level}}']], grid(0, 12, 24, 8), { bars: true })],
    }));
    out.push(appDashboard('logs-yourmafia', 'Logs: YourMafia', 'app="yourmafia"', {
        extra: [
            () => timeseries('yourmafia.com responses by class', [['sum by (status_class) (count_over_time({job="nginx", vhost="yourmafia", kind="access"} [$__interval]))', '{{status_class}}']], grid(0, 12, 12, 8)),
            () => logs('nginx errors (yourmafia)', '{job="nginx", vhost="yourmafia", kind="error"}', grid(12, 12, 12, 8)),
        ],
    }));

    nextId = 1;
    const v = 'vhost=~"$vhost"';
    out.push(dashboard('logs-nginx', 'Logs: nginx', [
        stat('Requests', `sum(count_over_time({job="nginx", kind="access", ${v}} [$__range]))`, grid(0, 0, 6, 4)),
        stat('5xx', `sum(count_over_time({job="nginx", kind="access", status_class="5xx", ${v}} [$__range]))`, grid(6, 0, 6, 4), { color: 'red' }),
        stat('4xx', `sum(count_over_time({job="nginx", kind="access", status_class="4xx", ${v}} [$__range]))`, grid(12, 0, 6, 4), { color: 'orange' }),
        stat('nginx error log lines', `sum(count_over_time({job="nginx", kind="error", ${v}} [$__range]))`, grid(18, 0, 6, 4), { color: 'purple' }),
        timeseries('Responses by class', [[`sum by (status_class) (count_over_time({job="nginx", kind="access", ${v}} [$__interval]))`, '{{status_class}}']], grid(0, 4, 12, 8)),
        timeseries('5xx by vhost', [[`sum by (vhost) (count_over_time({job="nginx", kind="access", status_class="5xx", ${v}} [$__interval]))`, '{{vhost}}']], grid(12, 4, 12, 8), { bars: true }),
        timeseries('Slow requests (rt > 2 s)', [[`sum by (vhost) (count_over_time({job="nginx", kind="access", ${v}} | regexp \`rt=(?P<rt>[\\d.]+)\` | rt > 2 [$__interval]))`, '{{vhost}}']], grid(0, 12, 12, 8), { bars: true }),
        bargauge('Top 5xx paths (range)', `topk(10, sum by (path) (count_over_time({job="nginx", kind="access", status_class="5xx", ${v}} | regexp \`"[A-Z]+ (?P<path>[^ ?"]+)\` [$__range])))`, '{{path}}', grid(12, 12, 12, 8)),
        logs('5xx requests', `{job="nginx", kind="access", status_class="5xx", ${v}} |~ "(?i)$search"`, grid(0, 20, 24, 10)),
        logs('nginx error log', `{job="nginx", kind="error", ${v}} |~ "(?i)$search"`, grid(0, 30, 24, 10)),
    ], [labelVar('vhost', 'vhost', '{job="nginx"}')], ['web']));

    nextId = 1;
    out.push(dashboard('logs-mail', 'Logs: mail', [
        stat('Sent', 'sum(count_over_time({job="mail"} |= "status=sent" [$__range]))', grid(0, 0, 6, 4), { color: 'green' }),
        stat('Deferred', 'sum(count_over_time({job="mail"} |= "status=deferred" [$__range]))', grid(6, 0, 6, 4), { color: 'orange' }),
        stat('Bounced', 'sum(count_over_time({job="mail"} |= "status=bounced" [$__range]))', grid(12, 0, 6, 4), { color: 'red' }),
        stat('Rejected (smtpd)', 'sum(count_over_time({job="mail"} |~ "NOQUEUE: reject" [$__range]))', grid(18, 0, 6, 4), { color: 'purple' }),
        timeseries('Delivery status', [
            ['sum(count_over_time({job="mail"} |= "status=sent" [$__interval]))', 'sent'],
            ['sum(count_over_time({job="mail"} |= "status=deferred" [$__interval]))', 'deferred'],
            ['sum(count_over_time({job="mail"} |= "status=bounced" [$__interval]))', 'bounced'],
        ], grid(0, 4, 12, 8), { bars: true, stack: false }),
        timeseries('Queue size (sampled each minute)', [['max(max_over_time({job="mailq"} | logfmt | unwrap total [$__interval]))', 'total'], ['max(max_over_time({job="mailq"} | logfmt | unwrap deferred [$__interval]))', 'deferred']], grid(12, 4, 12, 8), { stack: false }),
        logs('Warnings and errors', '{job="mail", level=~"warn|error"} |~ "(?i)$search"', grid(0, 12, 24, 10)),
        logs('All mail log lines', '{job="mail"} |~ "(?i)$search"', grid(0, 22, 24, 14)),
    ], [], ['mail']));

    nextId = 1;
    out.push(dashboard('logs-journal', 'Logs: systemd journal', [
        timeseries('Lines by unit', [['topk(12, sum by (unit) (count_over_time({job="journal", unit=~"$unit"} [$__interval])))', '{{unit}}']], grid(0, 0, 12, 8)),
        timeseries('Errors and warnings', [['sum by (level) (count_over_time({job="journal", unit=~"$unit", level=~"warn|error"} [$__interval]))', '{{level}}']], grid(12, 0, 12, 8), { bars: true }),
        logs('Errors', '{job="journal", unit=~"$unit", level="error"} |~ "(?i)$search"', grid(0, 8, 24, 10)),
        logs('All lines', '{job="journal", unit=~"$unit"} |~ "(?i)$search"', grid(0, 18, 24, 14)),
    ], [labelVar('unit', 'Unit', '{job="journal"}')], ['system']));

    nextId = 1;
    const q = '{job="mariadb-slow"} | regexp `Query_time: (?P<qt>[\\d.]+)`';
    out.push(dashboard('logs-mariadb-slow', 'Logs: MariaDB slow queries', [
        stat('Slow queries (range)', 'sum(count_over_time({job="mariadb-slow"} |= "Query_time" [$__range]))', grid(0, 0, 8, 4), { color: 'orange' }),
        stat('Slowest (s, range)', `max(max_over_time(${q} | unwrap qt [$__range]))`, grid(8, 0, 8, 4), { color: 'red' }),
        stat('Total time (s, range)', `sum(sum_over_time(${q} | unwrap qt [$__range]))`, grid(16, 0, 8, 4), { color: 'purple' }),
        timeseries('Slow queries per interval', [['sum(count_over_time({job="mariadb-slow"} |= "Query_time" [$__interval]))', 'queries']], grid(0, 4, 12, 8), { bars: true }),
        timeseries('Query time (max per interval)', [[`max(max_over_time(${q} | unwrap qt [$__interval]))`, 'max s']], grid(12, 4, 12, 8), { unit: 's', stack: false }),
        logs('Slow queries', '{job="mariadb-slow"} |= "Query_time" |~ "(?i)$search"', grid(0, 12, 24, 16)),
    ], [], ['database']));

    // Feed latency and Discord responsiveness (feed-latency work, 2026-11-21): reads the "[FeedLatency] posted" and
    // "[PerfMetrics] minute" lines (core/feeds/latency-ledger.js, core/perf/perf-metrics.js) and "[FeedHealth]".
    nextId = 1;
    const bot = '{job="pm2", app="CertiFriedUtility"}';
    const ctx = '| regexp `Context: (?P<ctx>\\{.*\\})` | line_format "{{.ctx}}" | json';
    const fl = `${bot} |= "[FeedLatency] posted" ${ctx} | backlog="0" | platform=~"$platform"`;
    const pm = `${bot} |= "[PerfMetrics] minute" ${ctx}`;
    const fq = (p, field, win = '1h') => `quantile_over_time(${p}, ${fl} | unwrap ${field} | __error__="" [${win}]) by (platform, kind)`;
    const ms = (title, exprs, pos) => timeseries(title, exprs, pos, { unit: 'ms', stack: false });
    // Go-live posts only (kind "live"): the platform's started_at -> Discord accepted our post, over a 30-minute window,
    // the same window jobs/go-live-speed-watch.js alerts on (rule GoLiveSlow). Posts the re-announcement cooldown held
    // back (delay="cooldown", 2026-11-23) and catch-up posts for streams live before we could announce them
    // (delay="catchup": added mid-stream or a restart, 2026-11-29) are left out here as there, each counted in its own panel.
    const gl = `${bot} |= "[FeedLatency] posted" |= "live" ${ctx} | kind="live" | backlog="0" | delay!~"cooldown|catchup" | platform=~"$platform"`;
    const glHeld = `${bot} |= "[FeedLatency] posted" |= "cooldown" ${ctx} | kind="live" | delay="cooldown" | platform=~"$platform"`;
    const glCatchUp = `${bot} |= "[FeedLatency] posted" |= "catchup" ${ctx} | kind="live" | delay="catchup" | platform=~"$platform"`;
    const gq = (p) => `quantile_over_time(${p}, ${gl} | unwrap total_ms | __error__="" [30m]) by (platform)`;
    out.push(dashboard('logs-feed-latency', 'Logs: feed latency and Discord response', [
        stat('Posts sent (range)', `sum(count_over_time(${bot} |= "[FeedLatency] posted" [$__range]))`, grid(0, 0, 6, 4)),
        stat('Feed sources down now', `sum(count_over_time(${bot} |= "[FeedHealth] Source down" [1h])) - sum(count_over_time(${bot} |= "[FeedHealth] Source recovered" [1h]))`, grid(6, 0, 6, 4), { thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'red', value: 1 }] } }),
        stat('Slow first answers > 2.5 s (range)', `sum(sum_over_time(${pm} | unwrap slow_acks | __error__="" [$__range]))`, grid(12, 0, 6, 4), { thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'orange', value: 1 }, { color: 'red', value: 20 }] } }),
        stat('Event-loop max (ms, range)', `max(max_over_time(${pm} | unwrap loop_max_ms | __error__="" [$__range]))`, grid(18, 0, 6, 4), { color: 'purple' }),
        ms('Source publish -> Discord post, p50 (1 h window)', [[fq(0.5, 'total_ms'), '{{platform}} {{kind}}']], grid(0, 4, 12, 9)),
        ms('Source publish -> Discord post, p95 (1 h window)', [[fq(0.95, 'total_ms'), '{{platform}} {{kind}}']], grid(12, 4, 12, 9)),
        ms('Detection (publish -> seen), p50', [[fq(0.5, 'detect_ms'), '{{platform}} {{kind}}']], grid(0, 13, 12, 8)),
        ms('Our side (seen -> posted), p50 and p95', [[fq(0.5, 'send_ms'), 'p50 {{platform}} {{kind}}'], [fq(0.95, 'send_ms'), 'p95 {{platform}} {{kind}}']], grid(12, 13, 12, 8)),
        timeseries('Posts by how they were found', [[`sum by (path) (count_over_time(${bot} |= "[FeedLatency] posted" ${ctx} | platform=~"$platform" [$__interval]))`, '{{path}}']], grid(0, 21, 12, 8), { bars: true }),
        ms('Event-loop delay (per minute)', [[`max(max_over_time(${pm} | unwrap loop_p99_ms | __error__="" [$__interval]))`, 'p99'], [`max(max_over_time(${pm} | unwrap loop_max_ms | __error__="" [$__interval]))`, 'max']], grid(12, 21, 12, 8)),
        ms('Interaction first answer (created -> ack)', [[`max(max_over_time(${pm} | unwrap ack_p50_ms | __error__="" [$__interval]))`, 'p50'], [`max(max_over_time(${pm} | unwrap ack_p95_ms | __error__="" [$__interval]))`, 'p95']], grid(0, 29, 12, 8)),
        timeseries('DB pool (sampled each minute)', [[`min(min_over_time(${pm} | unwrap db_free | __error__="" [$__interval]))`, 'free connections'], [`max(max_over_time(${pm} | unwrap db_queue | __error__="" [$__interval]))`, 'queued requests']], grid(12, 29, 12, 8), { stack: false }),
        ms('Go-live: stream start -> our post, p50 (30 min window)', [[gq(0.5), '{{platform}}']], grid(0, 37, 12, 9)),
        ms('Go-live: stream start -> our post, p95 (30 min window; alert limits: Twitch 120 s, Kick 180 s, Rumble 600 s, YouTube/TikTok 900 s)', [[gq(0.95), '{{platform}}']], grid(12, 37, 12, 9)),
        logs('Go-live speed alerts', `${bot} |= "[GoLiveSpeed]" != "[NewError]" |~ "(?i)$search"`, grid(0, 46, 12, 6)),
        stat('Go-live posts held by the re-announce cooldown (range; not in the p95)', `sum(count_over_time(${glHeld} [$__range]))`, grid(12, 46, 6, 6), { color: 'orange' }),
        stat('Catch-up go-live posts: live before we could announce (range; not in the p95)', `sum(count_over_time(${glCatchUp} [$__range]))`, grid(18, 46, 6, 6), { color: 'blue' }),
        logs('Feed health (down / recovered)', `${bot} |= "[FeedHealth]" |~ "(?i)$search"`, grid(0, 52, 24, 8)),
        logs('Posts sent', `${bot} |= "[FeedLatency] posted" |~ "(?i)$search"`, grid(0, 60, 24, 10)),
    ], [{ type: 'custom', name: 'platform', label: 'Platform', query: 'twitter,bluesky,youtube,tiktok,twitch,kick,rumble', includeAll: true, multi: true, allValue: '.+', current: { text: ['All'], value: ['$__all'] }, hide: 0 }], ['feeds']));

    // Trace by id (2026-11-22): every line of one interaction, typed command or dashboard request across processes
    // (cf-dashboard -> bot bridge -> CertiFriedUtility / cf-bots). core/correlation.js puts the id in each line's
    // Context JSON as "cid"; the X-CF-Cid response header and any logged line show it.
    out.push(traceDashboard());


    // Data handling (2026-11-22): the message-store write buffer (msgdb_*, utils/message-cache.js) and the heavy-check
    // queues (heavyq_*, core/heavy-queue.js) from the "[PerfMetrics] minute" line of every bot process.
    nextId = 1;
    const allBots = '{job="pm2", app=~"CertiFriedUtility|cf-bots"}';
    const pmAll = `${allBots} |= "[PerfMetrics] minute" ${ctx}`;
    const sumF = (f, win = '$__interval') => `sum(sum_over_time(${pmAll} | unwrap ${f} | __error__="" [${win}]))`;
    const maxF = (f, win = '$__interval') => `max(max_over_time(${pmAll} | unwrap ${f} | __error__="" [${win}]))`;
    const Q = ['screen', 'classify', 'ocr'];
    out.push(dashboard('logs-data-handling', 'Logs: message store and heavy-check queues', [
        stat('Messages stored (range)', `${sumF('msgdb_queued', '$__range')} + ${sumF('msgdb_saves', '$__range')}`, grid(0, 0, 6, 4)),
        stat('INSERT statements (range)', sumF('msgdb_statements', '$__range'), grid(6, 0, 6, 4), { color: 'purple' }),
        stat('Batch fallbacks / dropped (range)', `${sumF('msgdb_fallbacks', '$__range')} + ${sumF('msgdb_dropped', '$__range')}`, grid(12, 0, 6, 4), { thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'orange', value: 1 }, { color: 'red', value: 50 }] } }),
        stat('Heavy checks shed (range)', Q.map((q) => `${sumF(`heavyq_${q}_shed_low`, '$__range')} + ${sumF(`heavyq_${q}_shed_full`, '$__range')} + ${sumF(`heavyq_${q}_shed_stale`, '$__range')}`).join(' + '), grid(18, 0, 6, 4), { thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'orange', value: 1 }, { color: 'red', value: 100 }] } }),
        timeseries('Message saves vs INSERT statements', [[`${sumF('msgdb_queued')} + ${sumF('msgdb_saves')}`, 'messages stored'], [sumF('msgdb_statements'), 'INSERT statements'], [sumF('msgdb_batches'), 'batches']], grid(0, 4, 12, 8), { stack: false }),
        timeseries('Write buffer (rows per batch, buffered at sample)', [[maxF('msgdb_batch_max'), 'largest batch'], [maxF('msgdb_buffered'), 'buffered']], grid(12, 4, 12, 8), { stack: false }),
        timeseries('Queue depth (max per minute)', Q.map((q) => [maxF(`heavyq_${q}_depth_max`), q]), grid(0, 12, 12, 8), { stack: false }),
        ms('Queue wait p95 / max', Q.flatMap((q) => [[maxF(`heavyq_${q}_waits_p95_ms`), `${q} p95`], [maxF(`heavyq_${q}_waits_max_ms`), `${q} max`]]), grid(12, 12, 12, 8)),
        timeseries('Jobs started per minute', Q.map((q) => [sumF(`heavyq_${q}_started`), q]), grid(0, 20, 12, 8), { stack: false }),
        timeseries('Work shed (backpressure)', Q.flatMap((q) => [[sumF(`heavyq_${q}_shed_low`), `${q} low priority`], [sumF(`heavyq_${q}_shed_full`), `${q} full`], [sumF(`heavyq_${q}_shed_stale`), `${q} stale`]]), grid(12, 20, 12, 8), { bars: true }),
        logs('Shed and buffer warnings', `${allBots} |~ "HeavyQueue|MessageCache" |~ "(?i)$search"`, grid(0, 28, 24, 10)),
    ], [], ['database']));

    // Gemini keys (2026-11-22, utils/gemini-client.js): the gemini_* numbers in the "[PerfMetrics] minute" line of the
    // main bot (gemini_paid_usd is the month-to-date estimate from gemini_paid_spend) and the "[GeminiBudget]" lines.
    nextId = 1;
    const gm = `${bot} |= "[PerfMetrics] minute" ${ctx}`;
    const gLast = (f) => `max(last_over_time(${gm} | unwrap ${f} | __error__="" [5m]))`;
    const gSum = (f, win = '$__interval') => `sum(sum_over_time(${gm} | unwrap ${f} | __error__="" [${win}]))`;
    out.push(dashboard('logs-gemini', 'Logs: Gemini keys and paid budget', [
        stat('Paid spend this month (USD, estimate)', gLast('gemini_paid_usd'), grid(0, 0, 6, 4), { thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'orange', value: 15 }, { color: 'red', value: 20 }] } }),
        stat('Monthly cap (USD)', gLast('gemini_cap_usd'), grid(6, 0, 6, 4), { color: 'purple' }),
        stat('Paid-key requests (range)', gSum('gemini_paid_ok', '$__range'), grid(12, 0, 6, 4), { color: 'orange' }),
        stat('Skipped at the cap (range)', gSum('gemini_capped', '$__range'), grid(18, 0, 6, 4), { thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'red', value: 1 }] } }),
        timeseries('Paid spend this month (USD)', [[gLast('gemini_paid_usd'), 'spent'], [gLast('gemini_cap_usd'), 'cap']], grid(0, 4, 12, 8), { stack: false }),
        timeseries('Requests by key', [[gSum('gemini_free_ok'), 'free key'], [gSum('gemini_paid_ok'), 'paid key'], [gSum('gemini_fallbacks'), 'moved to paid'], [gSum('gemini_capped'), 'skipped at cap'], [gSum('gemini_failed'), 'failed']], grid(12, 4, 12, 8), { bars: true }),
        logs('Budget lines', `{job="pm2", owner="certifried"} |= "[GeminiBudget]" |~ "(?i)$search"`, grid(0, 12, 24, 12)),
    ], [], ['ai']));
    return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const dir = process.argv[2];
    if (!dir) { console.error('usage: generate.mjs <out-dir>'); process.exit(2); }
    fs.mkdirSync(dir, { recursive: true });
    for (const d of buildDashboards()) fs.writeFileSync(path.join(dir, `${d.uid}.json`), `${JSON.stringify(d, null, 2)}\n`, { mode: 0o644 });
    console.log(`wrote ${buildDashboards().length} dashboards to ${dir}`);
}
