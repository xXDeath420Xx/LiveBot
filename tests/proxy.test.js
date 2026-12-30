import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import ejs from 'ejs';
import { cfTime } from '../dashboard/services/time-tag.js';
import {
    parseBrackets, bracketsLabel, matchBrackets, decideProxy, webhookName, chunkContent, replyLine, frontText, cleanColor, cleanName,
} from '../core/proxy/logic.js';
import { frontVars } from '../core/proxy/stream-vars.js';
import { avatarUrl, removeAvatarFile } from '../core/proxy/avatars.js';
import { createProxyPageRouter } from '../dashboard/routes/proxy-page.js';
import proxyCommand from '../commands/community/proxy.js';
/*
 * Proxy members (core/proxy, migration 564): the pure rules, the /proxy command's shape, the stream bot's {front}
 * variables, the avatar file guard and the /proxy website page with a fake store. Names here are invented.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USER = '100000000000000564';
const ash = { id: 1, name: 'Ash', prefix: '[', suffix: ']', pronouns: 'they/them' };
const rowan = { id: 2, name: 'Rowan', prefix: 'r:', suffix: null };
const robin = { id: 3, name: 'Robin', prefix: 'ro:', suffix: null };

test('brackets: the word text marks the message; nothing around it is refused', () => {
    assert.deepEqual(parseBrackets('[text]'), { prefix: '[', suffix: ']' });
    assert.deepEqual(parseBrackets('A: text'), { prefix: 'A:', suffix: null });
    assert.deepEqual(parseBrackets('text -a'), { prefix: null, suffix: '-a' });
    assert.deepEqual(parseBrackets('{{TEXT}}'), { prefix: '{{', suffix: '}}' });
    assert.equal(parseBrackets('text'), null);
    assert.equal(parseBrackets('[]'), null);
    assert.equal(bracketsLabel(ash), '[text]');
    assert.equal(bracketsLabel({}), '');
});

test('matching: case is ignored, the inside is trimmed, the longest brackets win, empty brackets are not a message', () => {
    assert.deepEqual(matchBrackets('[ hello there ]', [ash]), { member: ash, content: 'hello there' });
    assert.deepEqual(matchBrackets('R: hi', [rowan]), { member: rowan, content: 'hi' });
    assert.equal(matchBrackets('ro: hi', [rowan, robin]).member, robin);
    assert.equal(matchBrackets('r: hi', [rowan, robin]).member, rowan);
    assert.equal(matchBrackets('[]', [ash]), null);
    assert.deepEqual(matchBrackets('[]', [ash], { hasFiles: true }), { member: ash, content: '' });
    assert.equal(matchBrackets('hello', [ash, rowan]), null);
    assert.equal(matchBrackets('[hello', [ash]), null);
});

test('decideProxy: brackets first, then autoproxy; \\ sends as yourself, \\\\ lets go of the latch', () => {
    const members = [ash, rowan];
    assert.equal(decideProxy({ content: '[hi]', members }).via, 'brackets');
    assert.equal(decideProxy({ content: 'hi', members, system: { autoproxy_mode: 'off' } }), null);
    const front = decideProxy({ content: 'hi', members, system: { autoproxy_mode: 'front' }, fronters: [{ id: 2 }, { id: 1 }] });
    assert.equal(front.member, rowan); assert.equal(front.via, 'autoproxy'); assert.equal(front.content, 'hi');
    assert.equal(decideProxy({ content: 'hi', members, system: { autoproxy_mode: 'front' }, fronters: [] }), null);
    assert.equal(decideProxy({ content: 'hi', members, system: { autoproxy_mode: 'member', autoproxy_member_id: 1 } }).member, ash);
    assert.equal(decideProxy({ content: 'hi', members, system: { autoproxy_mode: 'latch', latch_member_id: 2 } }).member, rowan);
    assert.equal(decideProxy({ content: '[hi]', members, system: { autoproxy_mode: 'latch' } }).latch, true);
    assert.equal(decideProxy({ content: '[hi]', members, system: { autoproxy_mode: 'front' } }).latch, false);
    assert.deepEqual(decideProxy({ content: '\\hi', members, system: { autoproxy_mode: 'member', autoproxy_member_id: 1 } }), { skip: 'escaped' });
    assert.deepEqual(decideProxy({ content: '\\\\', members, system: { autoproxy_mode: 'latch', latch_member_id: 1 } }), { skip: 'clear_latch' });
    // A member deleted since: autoproxy finds nobody rather than a stale id.
    assert.equal(decideProxy({ content: 'hi', members, system: { autoproxy_mode: 'member', autoproxy_member_id: 99 } }), null);
});

test('webhook names: display name, then the tag; words Discord refuses are broken up; 80 characters at most', () => {
    assert.equal(webhookName({ name: 'Ash' }), 'Ash');
    assert.equal(webhookName({ name: 'Ash', display_name: 'Ashley' }, { tag: '| The Grove' }), 'Ashley | The Grove');
    const odd = webhookName({ name: 'Discord Clyde' });
    assert.ok(!/discord|clyde/i.test(odd)); assert.equal(odd.replace(/\u200b/g, ''), 'Discord Clyde');
    assert.equal(webhookName({ name: 'x'.repeat(120) }).length, 80);
    assert.equal(webhookName({ name: '' }), 'Someone');
    assert.notEqual(webhookName({ name: 'everyone' }), 'everyone');
});

test('long messages are cut for the 2,000 character webhook limit at a line break or a space', () => {
    assert.deepEqual(chunkContent('short'), ['short']);
    assert.deepEqual(chunkContent(''), ['']);
    const long = `${'a'.repeat(1500)}\n${'b'.repeat(1500)}`;
    const parts = chunkContent(long);
    assert.deepEqual(parts, ['a'.repeat(1500), 'b'.repeat(1500)]);
    const words = Array.from({ length: 900 }, () => 'word').join(' ');
    for (const p of chunkContent(words)) assert.ok(p.length <= 2000);
    assert.equal(chunkContent(words).join(' '), words);
    for (const p of chunkContent('z'.repeat(4500))) assert.ok(p.length <= 2000);
});

test('reply line, front text, colours and names', () => {
    const line = replyLine({ authorId: '100000000000000001', content: 'see you [there](x)', url: 'https://discord.com/channels/1/2/3' });
    assert.match(line, /^-# ↪ <@100000000000000001>: see you therex · \[jump\]\(https:\/\/discord\.com\/channels\/1\/2\/3\)$/);
    assert.match(replyLine({ isWebhook: true, authorName: '*Ash*', content: '', url: 'u' }), /^-# ↪ \*\*Ash\*\* · \[jump\]\(u\)$/);
    assert.equal(replyLine(null), '');
    assert.equal(frontText([ash, rowan]), 'Ash (they/them) & Rowan');
    assert.equal(frontText([ash, rowan, { name: 'Sage' }]), 'Ash (they/them), Rowan & Sage');
    assert.equal(frontText([]), '');
    assert.equal(cleanColor('8B5CF6'), '#8b5cf6'); assert.equal(cleanColor('#abc'), null); assert.equal(cleanColor(''), null);
    assert.equal(cleanName('  Ash\n  Grove '), 'Ash Grove');
});

test('/proxy builds as a valid slash command (required options first, at most 25 per subcommand)', () => {
    const json = proxyCommand.data.toJSON();
    assert.equal(json.name, 'proxy');
    const walk = (opts) => {
        for (const o of opts || []) {
            if (o.type === 1) {
                const subs = o.options || [];
                assert.ok(subs.length <= 25, o.name);
                let seenOptional = false;
                for (const x of subs) { if (!x.required) seenOptional = true; else assert.ok(!seenOptional, `${o.name}: ${x.name} is required after an optional one`); }
            }
            if (o.type === 2) walk(o.options);
        }
    };
    walk(json.options);
    const names = json.options.map((o) => o.name).sort();
    assert.deepEqual(names, ['autoproxy', 'edit', 'front', 'help', 'member', 'system', 'whois']);
    assert.ok(JSON.stringify(json).length < 7500);
});

test('{front} on stream: the profile owner\'s front, "nobody" when nobody is set, empty without a system', async () => {
    const fronts = { '100000000000000001': [{ name: 'Ash', pronouns: 'they/them' }, { name: 'Rowan', display_name: 'Ro' }], '100000000000000002': [] };
    const v = frontVars({ ownerOf: async (pid) => ({ 1: '100000000000000001', 2: '100000000000000002', 3: '100000000000000003' })[pid] || null,
        fronters: async (uid) => fronts[uid] ?? null });
    assert.deepEqual(await v.values({ profileId: 1, template: 'no variable' }), {});
    assert.deepEqual(await v.values({ profileId: 1, template: 'Now: {front}' }), { front: 'Ash (they/them) & Ro', 'front.names': 'Ash & Ro' });
    assert.deepEqual(await v.values({ profileId: 2, template: '{front.names}' }), { front: 'nobody', 'front.names': 'nobody' });
    assert.deepEqual(await v.values({ profileId: 3, template: '{front}' }), { front: '', 'front.names': '' });
    assert.deepEqual(v.names, ['front', 'front.names']);
});

test('avatars: only our own file names make a link or get deleted', async () => {
    assert.equal(avatarUrl('proxy_100000000000000564_12_1798000000000.png', 'https://example.test'), 'https://example.test/uploads/proxy_100000000000000564_12_1798000000000.png');
    assert.equal(avatarUrl('../../.env'), null);
    assert.equal(avatarUrl('avatar_1.png'), null);
    assert.equal(await removeAvatarFile('../server.js'), false);
    assert.equal(await removeAvatarFile('proxy_1/../../x.png'), false);
});

function fakeStore() {
    const calls = [];
    let members = [{ id: 7, name: 'Ash', prefix: '[', suffix: ']', avatar_file: null, message_count: 0 }];
    let fronters = [];
    const store = {
        getSystem: async () => ({ name: 'The Grove', tag: null, autoproxy_mode: 'off', front_public: 1 }),
        listMembers: async () => members,
        getFronters: async () => fronters,
        recentSwitches: async () => [],
        setFront: async (u, ids) => { calls.push(['setFront', u, ids]); fronters = members.filter((m) => ids.includes(m.id)); return fronters; },
        addMember: async (u, f) => { calls.push(['addMember', u, f]); const m = { id: 8, ...f }; members = [...members, m]; return m; },
        findMember: async (u, id) => members.find((m) => String(m.id) === String(id)) || null,
        updateMember: async (u, id, p) => { calls.push(['updateMember', u, id, p]); return { ...members.find((m) => m.id === id), ...p }; },
        deleteMember: async (u, id) => { calls.push(['deleteMember', u, id]); return members.find((m) => String(m.id) === String(id)); },
        updateSystem: async (u, p) => { calls.push(['updateSystem', u, p]); return p; },
    };
    return { store, calls };
}

async function app() {
    const { store, calls } = fakeStore();
    const session = {};
    const a = express();
    a.use((req, res, next) => { req.session = session; if (req.headers['x-user']) req.user = { id: req.headers['x-user'] }; next(); });
    a.set('view engine', 'ejs');
    a.engine('ejs', (file, locals, cb) => cb(null, JSON.stringify({ view: path.basename(file), signedIn: locals.signedIn, message: locals.message, error: locals.error, members: locals.members.length })));
    a.set('views', path.join(root, 'dashboard/views'));
    const avatars = { AVATAR_MAX_BYTES: 1024, avatarUrl: () => null, saveAvatarFromBuffer: async () => 'proxy_1_8_1798000000000.png', removeAvatarFile: async () => true };
    a.use(createProxyPageRouter({ store, avatars, limits: false }));
    const server = http.createServer(a);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const go = async (p, { method = 'GET', body = null, user = USER } = {}) => {
        const headers = { ...(user ? { 'x-user': user } : {}), ...(typeof body === 'string' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) };
        const res = await fetch(base + p, { method, redirect: 'manual', headers, body });
        const text = await res.text();
        let page = null;
        try { page = JSON.parse(text); } catch { /* a redirect */ }
        return { status: res.status, location: res.headers.get('location'), page };
    };
    return { go, calls, close: () => new Promise((r) => server.close(r)) };
}

test('/proxy page: signed out asks to sign in; signed in lists the system; every change needs a sign-in', async () => {
    const t = await app();
    try {
        const out = await t.go('/proxy', { user: null });
        assert.equal(out.page.signedIn, false);
        const inn = await t.go('/proxy');
        assert.equal(inn.page.signedIn, true); assert.equal(inn.page.members, 1);
        const anon = await t.go('/proxy/front', { method: 'POST', body: 'front=7', user: null });
        assert.equal(anon.status, 303); assert.equal(t.calls.length, 0);
    } finally { await t.close(); }
});

test('/proxy page: front, add (brackets parsed, colour checked), delete needs the box ticked, settings', async () => {
    const t = await app();
    try {
        let r = await t.go('/proxy/front', { method: 'POST', body: 'front=7&front=999' });
        assert.equal(r.location, '/proxy#front');
        assert.deepEqual(t.calls.at(-1), ['setFront', USER, [7, 999]]);
        assert.match((await t.go('/proxy')).page.message, /Fronting: Ash/);

        const fd = new FormData();
        fd.set('name', 'Rowan'); fd.set('brackets', 'R: text'); fd.set('pronouns', 'she/her'); fd.set('colour', '#22aa88');
        fd.set('avatar', new Blob([Buffer.from('png')], { type: 'image/png' }), 'r.png');
        r = await t.go('/proxy/members', { method: 'POST', body: fd });
        assert.equal(r.status, 303);
        const add = t.calls.find((c) => c[0] === 'addMember');
        assert.deepEqual(add[2], { name: 'Rowan', pronouns: 'she/her', color: '#22aa88', prefix: 'R:', suffix: null });
        assert.deepEqual(t.calls.find((c) => c[0] === 'updateMember')[3], { avatar_file: 'proxy_1_8_1798000000000.png' });

        const bad = new FormData(); bad.set('name', 'Sage'); bad.set('colour', 'purple');
        await t.go('/proxy/members', { method: 'POST', body: bad });
        assert.match((await t.go('/proxy')).page.error, /colour looks like/);
        const badB = new FormData(); badB.set('name', 'Sage'); badB.set('brackets', '[]');
        await t.go('/proxy/members', { method: 'POST', body: badB });
        assert.match((await t.go('/proxy')).page.error, /word text/);

        await t.go('/proxy/members/7/delete', { method: 'POST', body: 'confirm=' });
        assert.ok(!t.calls.some((c) => c[0] === 'deleteMember'));
        await t.go('/proxy/members/7/delete', { method: 'POST', body: 'confirm=yes' });
        assert.deepEqual(t.calls.at(-1), ['deleteMember', USER, '7']);

        await t.go('/proxy/system', { method: 'POST', body: 'name=The+Grove&tag=%7C+G&autoproxy_mode=member&autoproxy_member_id=7&front_public=yes' });
        assert.deepEqual(t.calls.at(-1), ['updateSystem', USER, { name: 'The Grove', tag: '| G', autoproxy_mode: 'member', front_public: true, autoproxy_member_id: 7 }]);
        await t.go('/proxy/system', { method: 'POST', body: 'autoproxy_mode=sideways' });
        assert.equal(t.calls.at(-1)[2].autoproxy_mode, 'off');
        assert.equal(t.calls.at(-1)[2].front_public, false);
    } finally { await t.close(); }
});

test('the /proxy page renders signed out and signed in, with the CSRF token on every form', () => {
    const file = path.join(root, 'dashboard/views/proxy.ejs');
    const src = fs.readFileSync(file, 'utf8');
    const opts = { views: [path.join(root, 'dashboard/views')] };
    const common = { cfTime, bracketsLabel, frontText, avatarUrl: () => null, modes: ['off', 'front', 'latch', 'member'], csrfToken: 'tok' };
    const out = ejs.render(src, { ...common, signedIn: false, members: [], fronters: [], switches: [] }, { ...opts, filename: file });
    assert.match(out, /Sign in with Discord/);
    const members = [{ id: 7, name: 'Ash', prefix: '[', suffix: ']', color: '#8b5cf6', message_count: 3 }, { id: 8, name: 'Ro<b>wan', message_count: 0 }];
    const inn = ejs.render(src, { ...common, signedIn: true, system: { name: 'The Grove', autoproxy_mode: 'front', front_public: 1, front_changed_at: new Date() },
        members, fronters: [members[0]], switches: [{ member_names: 'Ash', switched_at: new Date() }], message: 'Saved.' }, { ...opts, filename: file });
    const forms = (inn.match(/<form /g) || []).length;
    assert.equal(forms, 2 * members.length + 3);
    assert.equal((inn.match(/name="_csrf" value="tok"/g) || []).length, forms);
    assert.equal((inn.match(/\?_csrf=tok/g) || []).length, members.length + 1);
    assert.ok(!inn.includes('Ro<b>wan')); assert.ok(inn.includes('Ro&lt;b&gt;wan'));
    assert.match(inn, /Now: <strong>Ash<\/strong>/);
});

test('the "Who is fronting" overlay: a type with defaults, cleaned settings and a Test frame', async () => {
    const { withDefaults, OVERLAY_TYPES } = await import('../core/stream-bot/overlays/config.js');
    const { sampleFrames } = await import('../core/stream-bot/overlays/widgets.js');
    assert.ok(OVERLAY_TYPES.some((t) => t.type === 'front'));
    const d = withDefaults('front', {});
    assert.equal(d.label, 'Fronting'); assert.equal(d.showAvatars, true); assert.equal(d.hideWhenNobody, false);
    const c = withDefaults('front', { label: 'x'.repeat(100), showAvatars: false, hideWhenNobody: true, nobodyText: 'Quiet' });
    assert.equal(c.label.length, 40); assert.equal(c.showAvatars, false); assert.equal(c.hideWhenNobody, true); assert.equal(c.nobodyText, 'Quiet');
    const [[kind, data]] = sampleFrames('front', d);
    assert.equal(kind, 'front'); assert.equal(data.front.members.length, 2);
});

test('store: a front change tells the overlays; the autoproxy latch moving on a message does not', async () => {
    const store = await import('../core/proxy/store.js');
    const seen = [];
    const off = store.onFrontChange((id) => seen.push(id));
    store._setDb({ execute: async () => [[], []], query: async () => [[], []] });
    try {
        store.invalidateSystem('111');
        await store.setLatch('222', 5);
        assert.deepEqual(seen, ['111']);
    } finally { off(); store._setDb(null); }
});
