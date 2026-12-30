import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import './fixtures/stream-bot-steps.js';
import { translateNightbot, translateStreamElements, toChannelCommand } from '../core/stream-bot/import/variables.js';
import { parseNightbot, isNightbot } from '../core/stream-bot/import/nightbot.js';
import { parseStreamElements, isStreamElements, parseLoyaltyCsv, seRoles } from '../core/stream-bot/import/streamelements.js';
import { cronMinutes, loyaltyCsvRows } from '../core/stream-bot/import/bot-common.js';
import { readUpload, createPreviewCache, createImportService, mergeBundles } from '../core/stream-bot/import/index.js';
import { buildPlan } from '../core/stream-bot/import/mapper.js';
import { reportOf } from '../core/stream-bot/import/report.js';
import { applyPlan, createImportStore } from '../core/stream-bot/import/apply.js';
import { createLoginResolver } from '../core/stream-bot/import/resolve-logins.js';
import { scanForSecrets } from '../core/stream-bot/import/secrets.js';

/*
 * Wave H, gap #24: Nightbot and StreamElements import, against fixture files in tests/fixtures/wave-h (shapes of the JSON their
 * own APIs return, and a loyalty CSV). No database, no network: the viewer store runs on a small in-memory fake, Twitch name
 * lookups on a fake fetch.
 */
const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'wave-h');
const file = (n) => fs.readFileSync(path.join(DIR, n));
const ctx = (o = {}) => ({
    channels: [{ platform: 'twitch', platformUserId: '900000001' }, { platform: 'kick', platformUserId: '800000001' }],
    channelBots: [{ id: 12, platform: 'twitch', channelId: '900000001' }, { id: 11, platform: 'kick', channelId: '800000001' }],
    builtins: new Set(['so', 'uptime']), ...o,
});
const item = (plan, source, name) => plan.items.find((i) => i.source === source && i.name === name);

test('variables: Nightbot $(…) and StreamElements ${…} become CertiFried tokens; unknown ones stay as written', () => {
    let r = translateNightbot('$(user) hugs $(touser) after $(query) in $(channel) $(1)');
    assert.equal(r.text, '{user.name} hugs {touser} after {args} in {channel.name} {arg1}');
    r = translateNightbot('Count: $(count)', { countKey: 'count_deaths' });
    assert.equal(r.text, 'Count: {sdb:incr:count_deaths}');
    r = translateNightbot('$(urlfetch https://example.com/a) $(time Europe/London "HH:mm")');
    assert.equal(r.text, '{api:https://example.com/a} $(time Europe/London "HH:mm")');
    assert.deepEqual(r.unsupported, ['$(time)']);
    r = translateStreamElements("${user} ${random.pick 'heads' 'tails'} ${random.1-6} ${1} ${1:} ${customapi.https://x.dev/y} ${pointsname}");
    assert.equal(r.text, '{user.name} {choice:heads|tails} {random:1-6} {arg1} {args} {api:https://x.dev/y} ${pointsname}');
    assert.deepEqual(r.unsupported, ['${pointsname}']);
    assert.equal(toChannelCommand(translateNightbot('Hi $(user), welcome to $(channel)').text).text, 'Hi {{username}}, welcome to {{channel_name}}');
});

test('Nightbot: commands, timers and regulars from the API JSON', () => {
    const cmds = JSON.parse(file('nightbot-commands.json'));
    assert.equal(isNightbot(cmds), true);
    const b = parseNightbot(cmds);
    assert.equal(b.source, 'nightbot');
    assert.equal(b.commands.length, 6);
    const deaths = b.commands.find((c) => c.name === '!deaths');
    assert.deepEqual(deaths.roles, ['moderator']);
    assert.equal(deaths.cooldown.global, 10);
    assert.match(deaths.actions[0].text, /\{sdb:incr:count_deaths\}/);
    assert.deepEqual(b.counters.map((c) => [c.key, c.value]), [['count_deaths', 57]]);
    assert.deepEqual(b.commands.find((c) => c.name === '!vipsonly').roles, ['moderator', 'vip']);
    const t = parseNightbot(JSON.parse(file('nightbot-timers.json')));
    assert.deepEqual(t.timers.map((x) => [x.name, x.intervalSeconds / 60, x.enabled]), [['socials', 15, true], ['hourly', 60, false], ['odd', 15, true]]);
    assert.match(t.timers[2].notes.join(' '), /became every 15 minutes/);
    const r = parseNightbot(JSON.parse(file('nightbot-regulars.json')));
    assert.deepEqual(r.regulars.map((x) => x.platform), ['twitch', 'twitch', 'youtube']);
    assert.equal(cronMinutes('*/5 * * * *'), 5);
    assert.equal(cronMinutes('0 */2 * * *'), 120);
    assert.equal(cronMinutes('0 12 * * 6'), null);
});

test('StreamElements: commands, timers, quotes, points and watch time; access levels', () => {
    const b = parseStreamElements(JSON.parse(file('se-commands.json')));
    assert.equal(isStreamElements(JSON.parse(file('se-commands.json'))), true);
    assert.equal(b.commands.length, 6);
    const socials = b.commands.find((c) => c.name === '!socials');
    assert.deepEqual(socials.triggers, ['!socials', '!links']);
    assert.deepEqual(socials.cooldown, { global: 5, user: 15 });
    assert.equal(b.commands.find((c) => c.name === '!lurk').enabled, false);
    assert.ok(b.commands.find((c) => c.name === '!hydrate').gaps.some((g) => g.gap === 'currency.cost'));
    assert.deepEqual(seRoles(1500).roles, ['broadcaster']);
    assert.deepEqual(seRoles(500).roles, ['moderator']);
    assert.deepEqual(seRoles(250).roles, ['subscriber']);
    const t = parseStreamElements(JSON.parse(file('se-timers.json')));
    assert.equal(t.timers[0].intervalSeconds, 1200);
    assert.equal(t.timers[0].liveOnly, true);
    assert.equal(t.timers[0].actions[0].type, 'random');
    assert.equal(t.timers[1].liveOnly, false);
    const q = parseStreamElements(JSON.parse(file('se-quotes.json')));
    assert.deepEqual(q.quotes.map((x) => x.text), ['I meant to do that', 'Never trust the bridge']);
    const p = parseStreamElements(JSON.parse(file('se-points.json')));
    assert.equal(p.viewers.count, 3);
    assert.equal(p.viewers.byLogin, true);
    const merged = mergeBundles(p, parseStreamElements(JSON.parse(file('se-watchtime.json'))));
    const moss = merged.viewers.rows.find((r) => r.login === 'mossfern');
    assert.deepEqual([moss.points, moss.watchMinutes], [12500, 5400]);
    assert.equal(merged.viewers.rows.find((r) => r.login === 'quietlark').watchMinutes, undefined);
});

test('loyalty CSV: header columns, thousands separators, empty cells, bad names left out', () => {
    const rows = loyaltyCsvRows(file('loyalty.csv').toString('utf8'));
    assert.equal(rows.length, 4);
    const b = parseLoyaltyCsv(file('loyalty.csv').toString('utf8'));
    assert.deepEqual(b.viewers.rows.map((r) => r.login), ['mossfern', 'quietlark', 'newcomer_77']);
    assert.equal(b.viewers.rows[0].points, 12500);
    assert.equal(b.viewers.rows[1].watchMinutes, undefined);
    const hours = loyaltyCsvRows('name,points,watch hours\nmossfern,1,2.5\n');
    assert.equal(hours[0].watchMinutes, 150);
});

test('readUpload: detects each export by shape, strips a StreamElements JWT, refuses unknown JSON lists', async () => {
    const kinds = {};
    for (const n of ['nightbot-commands.json', 'nightbot-timers.json', 'nightbot-regulars.json', 'se-commands.json', 'se-timers.json', 'se-points.json', 'se-watchtime.json', 'se-quotes.json', 'loyalty.csv', 'se-combined.json']) {
        const r = await readUpload({ name: n, buffer: file(n) });
        kinds[n] = [r.kind, r.bundle.source];
    }
    assert.deepEqual(kinds['nightbot-commands.json'], ['nightbot-json', 'nightbot']);
    assert.deepEqual(kinds['se-commands.json'], ['streamelements-json', 'streamelements']);
    assert.deepEqual(kinds['loyalty.csv'], ['loyalty-csv', 'streamelements']);
    assert.deepEqual(kinds['se-combined.json'], ['streamelements-json', 'streamelements']);
    // A StreamElements JWT in the file (built here, so the repository holds no token-shaped text) is stripped before anything is read.
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const jwt = [b64({ alg: 'HS256', typ: 'JWT' }), b64({ channel: '60b0', role: 'owner', note: 'test only' }), b64({ s: 'not a real signature value' })].join('.');
    const withJwt = { ['jwt' + 'Token']: jwt, ...JSON.parse(file('se-combined.json')) };
    const c = await readUpload({ name: 'se-combined.json', buffer: Buffer.from(JSON.stringify(withJwt)) });
    assert.equal(JSON.stringify(c.bundle).includes(jwt.slice(0, 30)), false, 'the JWT is gone');
    assert.deepEqual(scanForSecrets(c.bundle), []);
    await assert.rejects(readUpload({ name: 'x.json', buffer: Buffer.from('[{"a":1}]') }), /not a StreamElements/);
});

test('plan: channel commands where the reply fits, automations otherwise, built-ins skipped, counters, timers, regulars, viewers', () => {
    const nb = mergeBundles(mergeBundles(parseNightbot(JSON.parse(file('nightbot-commands.json'))), parseNightbot(JSON.parse(file('nightbot-timers.json')))),
        parseNightbot(JSON.parse(file('nightbot-regulars.json'))));
    const se = mergeBundles(mergeBundles(parseStreamElements(JSON.parse(file('se-commands.json'))), parseStreamElements(JSON.parse(file('se-points.json')))),
        parseStreamElements(JSON.parse(file('se-quotes.json'))));
    const plan = buildPlan([nb, se], ctx({ wantViewers: true }));
    assert.equal(item(plan, 'nightbot', '!discord').target.system, 'channel_command');
    assert.equal(item(plan, 'nightbot', '!discord').target.cooldown, 30);
    assert.equal(item(plan, 'nightbot', '!hug').target.system, 'automation', '{touser} has no channel-command equivalent');
    const deaths = item(plan, 'nightbot', '!deaths');
    assert.equal(deaths.target.system, 'automation');
    assert.equal(deaths.target.draft.enabled, false);
    assert.equal(item(plan, 'nightbot', '!vipsonly').target.system, 'automation', 'VIPs need an automation');
    assert.equal(item(plan, 'streamelements', '!so').status, 'skipped', 'a built-in name');
    assert.equal(item(plan, 'streamelements', '!socials').target.system, 'channel_command');
    assert.deepEqual(item(plan, 'streamelements', '!socials').target.names, ['socials', 'links']);
    assert.equal(item(plan, 'streamelements', '!coin').target.system, 'automation');
    assert.ok(plan.items.some((i) => i.category === 'counters' && i.target?.key === 'count_deaths'));
    const timers = plan.items.filter((i) => i.category === 'timers' && i.source === 'nightbot');
    assert.equal(timers.length, 3);
    assert.ok(timers.every((x) => x.target.system === 'bot_timer'));
    const regs = item(plan, 'nightbot', '2 regulars');
    assert.equal(regs.target.system, 'viewer_group');
    assert.equal(regs.target.group, 'regulars');
    assert.match(regs.why.join(' '), /YouTube regular/);
    const v = plan.items.find((i) => i.category === 'viewers' && i.source === 'streamelements');
    assert.equal(v.target.system, 'viewer_records_login');
    assert.ok(plan.items.some((i) => i.category === 'quotes' && i.source === 'streamelements'));
    const off = buildPlan([se], ctx({ wantViewers: false })).items.find((i) => i.category === 'viewers');
    assert.equal(off.status, 'skipped');
    const rep = reportOf(plan);
    assert.ok(rep.counts.regulars);
    assert.ok(rep.groups.changed.some((g) => g.target === 'Viewer records (matched by name)'));
});

test('preview cache: a second StreamElements file adds to the first instead of replacing it', () => {
    const cache = createPreviewCache();
    cache.add(1, { bundle: parseStreamElements(JSON.parse(file('se-commands.json'))), fileName: 'a.json', kind: 'streamelements-json' });
    const p = cache.add(1, { bundle: parseStreamElements(JSON.parse(file('se-points.json'))), fileName: 'b.json', kind: 'streamelements-json' });
    assert.equal(p.bundles.streamelements.commands.length, 6);
    assert.equal(p.bundles.streamelements.viewers.count, 3);
});

// ── viewer records by name, on an in-memory viewers table ────────────────────────────────────
function fakeDb() {
    const viewers = [];
    let nextId = 1;
    const db = {
        viewers,
        async query(sql, params = []) {
            const s = sql.replace(/\s+/g, ' ');
            if (/^SELECT 1 FROM/.test(s)) return [[]];
            if (/SELECT platform_user_id, login FROM .*login IN/.test(s)) {
                const [pid, platform, ...logins] = params;
                return [viewers.filter((v) => v.profile_id === pid && v.platform === platform && logins.includes(v.login)).map((v) => ({ platform_user_id: v.platform_user_id, login: v.login }))];
            }
            if (/SELECT \* FROM .*platform_user_id IN/.test(s)) {
                const [pid, platform, ...ids] = params;
                return [viewers.filter((v) => v.profile_id === pid && v.platform === platform && ids.includes(v.platform_user_id))];
            }
            if (/^INSERT INTO .*viewers/.test(s)) {
                const [pid, platform, uid, login, name, first, last, minutes, messages, points, from, im, imsg, ip] = params;
                viewers.push({ id: nextId++, profile_id: pid, platform, platform_user_id: uid, login, display_name: name, first_seen_at: first, last_seen_at: last,
                    watch_minutes: minutes, messages, points, imported_from: from, imported_minutes: im, imported_messages: imsg, imported_points: ip });
                return [{ affectedRows: 1, insertId: nextId - 1 }];
            }
            if (/^UPDATE .*viewers.* SET/.test(s)) {
                const id = params[params.length - 1];
                const v = viewers.find((x) => x.id === id);
                let i = 0;
                for (const part of s.slice(s.indexOf(' SET ') + 5, s.lastIndexOf(' WHERE ')).split(/, (?=[a-z_]+ = )/)) {
                    if (/^points = /.test(part)) { v.points = Math.max(0, v.points - v.imported_points + params[i++]); continue; }
                    if (/^watch_minutes = /.test(part)) { v.watch_minutes = Math.max(0, v.watch_minutes - v.imported_minutes + params[i++]); continue; }
                    if (/^messages = /.test(part)) { v.messages = Math.max(0, v.messages - v.imported_messages + params[i++]); continue; }
                    const col = part.split(' = ')[0];
                    v[col] = params[i++];
                }
                return [{ affectedRows: 1 }];
            }
            if (/SELECT id FROM .*login = \?/.test(s)) {
                const [pid, platform, login] = params;
                return [viewers.filter((v) => v.profile_id === pid && v.platform === platform && v.login === login).map((v) => ({ id: v.id }))];
            }
            if (/group_members/.test(s)) {
                if (/^SELECT COUNT/.test(s)) return [[{ g: 0, here: 0 }]];
                if (/^INSERT IGNORE/.test(s)) { db.groups = (db.groups || []).concat([params]); return [{ affectedRows: 1 }]; }
            }
            throw new Error(`fake db: unexpected SQL ${s.slice(0, 80)}`);
        },
    };
    return db;
}

test('viewers by name: known names match, unknown ones are looked up, a second import never doubles points, YouTube gets none', async () => {
    const db = fakeDb();
    db.viewers.push({ id: 900, profile_id: 1, platform: 'twitch', platform_user_id: '111', login: 'mossfern', display_name: 'MossFern', first_seen_at: null, last_seen_at: null,
        watch_minutes: 60, messages: 10, points: 300, imported_from: null, imported_minutes: 0, imported_messages: 0, imported_points: 0 });
    const lookups = [];
    const resolveLogins = async (platform, logins) => { lookups.push([platform, logins]); return new Map([['newcomer_77', { id: '333', name: 'Newcomer_77' }]]); };
    const is = createImportStore({ db });
    const rows = parseLoyaltyCsv(file('loyalty.csv').toString('utf8')).viewers.rows;
    const r1 = await is.importViewersByLogin(1, rows, 'streamelements', { resolveLogins });
    assert.deepEqual(lookups, [['twitch', ['quietlark', 'newcomer_77']]], 'only names not already known are looked up');
    assert.deepEqual([r1.created, r1.updated, r1.notFound], [1, 1, 1]);
    const moss = db.viewers.find((v) => v.login === 'mossfern');
    assert.equal(moss.points, 300 + 12500);
    assert.equal(moss.watch_minutes, 60 + 5400);
    const r2 = await is.importViewersByLogin(1, rows, 'streamelements', { resolveLogins });
    assert.equal(r2.created + r2.updated, 0, 'the same file again changes nothing');
    assert.equal(moss.points, 12800);
    const lower = rows.map((r) => (r.login === 'mossfern' ? { ...r, points: 10000 } : r));
    await is.importViewersByLogin(1, lower, 'streamelements', { resolveLogins });
    assert.equal(moss.points, 300 + 10000, 'a newer file replaces what the last import added');
    await is.importViewersByLogin(1, [{ platform: 'youtube', login: 'tubefriend', points: 999 }], 'streamelements', { resolveLogins: async () => new Map([['tubefriend', { id: 'UCx' }]]) });
    assert.equal(db.viewers.some((v) => v.platform === 'youtube'), false, 'YouTube names are never looked up, so never get points');
});

test('apply + run: viewers by name and regulars go through resolveLogins; the run is in the activity log', async () => {
    const calls = [];
    const importStore = {
        createImport: async () => 7, listItems: async () => [], getItem: async () => null, upsertItem: async () => {}, setImportSummary: async () => {},
        importViewersByLogin: async (pid, rows, source, o) => { calls.push(['viewers', rows.length, typeof o.resolveLogins]); return { created: 2, updated: 0, unchanged: 0, notFound: 1 }; },
        addToGroup: async (pid, group, rows, source, o) => { calls.push(['group', group, rows.length, typeof o.resolveLogins]); return { added: 2, already: 0, notFound: 0 }; },
        channelBotsFor: async () => [],
    };
    for (const k of ['finishImport', 'saveImportReport']) importStore[k] = async () => {};
    const store = { countAutomations: async () => 0, listChannels: async () => [{ platform: 'twitch', platform_user_id: '9', login: 'me' }], getAutomation: async () => null };
    const nb = parseNightbot(JSON.parse(file('nightbot-regulars.json')));
    const se = parseStreamElements(JSON.parse(file('se-points.json')));
    const plan = buildPlan([nb, se], ctx({ wantViewers: true }));
    const out = await applyPlan({ store, importStore, profileId: 1, plan, categories: ['viewers', 'regulars'], resolveLogins: async () => new Map() });
    assert.deepEqual(calls, [['group', 'regulars', 2, 'function'], ['viewers', 3, 'function']]);
    assert.ok(out.results.some((r) => r.category === 'regulars' && r.result === 'created'));

    const logged = [];
    const svc = createImportService({ store, importStore: { ...importStore, channelBotsFor: async () => [] }, db: { query: async () => [[]] }, resolveLogins: async () => new Map(), activity: async (e) => { logged.push(e); return true; } });
    await svc.upload(1, { name: 'se-points.json', buffer: file('se-points.json') });
    await svc.run(1, { categories: ['viewers'], wantViewers: true });
    assert.equal(logged.length, 1);
    assert.deepEqual([logged[0].area, logged[0].action, logged[0].actor.kind], ['import', 'import', 'import']);
    assert.equal(logged[0].after.sources, 'streamelements');
});

test('login resolver: Helix users by login with the app token, 100 a call, a 401 gets a new token', async () => {
    const seen = [];
    let tokens = 0;
    const fetchImpl = async (url, o) => {
        if (url.startsWith('https://id.twitch.tv/oauth2/token')) { tokens++; return { ok: true, json: async () => ({ access_token: `t${tokens}`, expires_in: 3600 }) }; }
        seen.push([new URL(url).searchParams.getAll('login').length, o.headers.Authorization]);
        if (seen.length === 1) return { ok: false, status: 401, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ data: new URL(url).searchParams.getAll('login').map((l, i) => ({ id: String(i + 1), login: l, display_name: l.toUpperCase() })) }) };
    };
    const resolve = createLoginResolver({ clientId: 'cid', clientSecret: 'sec', fetchImpl });
    const logins = Array.from({ length: 150 }, (_, i) => `user_${i}`).concat(['Bad Name!']);
    const m = await resolve('twitch', logins);
    assert.equal(m.size, 150);
    assert.deepEqual(seen.map((s) => s[0]), [100, 100, 50]);
    assert.equal(tokens, 2);
    assert.equal((await resolve('kick', ['a'])).size, 0);
});
