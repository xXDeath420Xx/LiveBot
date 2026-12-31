// scripts/bungie-check.mjs is run against the real API with the real key, and what it prints is copied into a
// chat: no key, no name, no id and no value of a player's field may be in it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runCheck, shapeOf, splitName } from '../scripts/bungie-check.mjs';

const KEY = 'fake-key-for-this-test';
const SECRETS = [KEY, 'Sample Guardian', '4611686010000000001', '2305843000000000001', 'Sample Clan', '7000001', 'said by the player'];

function answerTo(url, options) {
    const p = new URL(url).pathname.replace('/Platform', '');
    if (p === '/Settings/') return { systems: { Destiny2: { enabled: true }, Other: { enabled: true } } };
    if (p === '/Destiny2/Manifest/') return { version: '1', jsonWorldComponentContentPaths: { en: { DestinyClassDefinition: '/common/x.json' } } };
    if (p.startsWith('/Destiny2/SearchDestinyPlayer')) {
        return JSON.parse(options.body).displayName === 'Sample Guardian'
            ? [{ membershipType: 3, membershipId: '4611686010000000001', displayName: 'Sample Guardian' }] : [];
    }
    if (p === '/Destiny2/Vendors/') return { vendors: { data: { 2190858386: { nextRefreshDate: '2026-01-06T17:00:00Z' } } }, sales: { data: { 2190858386: { saleItems: { 1: { itemHash: 5 } } } } } };
    if (p === '/Destiny2/Milestones/') return { 123: { milestoneHash: 123, activities: [] } };
    if (p.startsWith('/GroupV2/User/')) return { results: [{ group: { groupId: '7000001', name: 'Sample Clan' } }] };
    if (p.startsWith('/GroupV2/')) return { detail: { name: 'Sample Clan', motto: 'said by the player' }, results: [{ isOnline: true }] };
    if (p.endsWith('AggregateActivityStats/')) return { activities: [{ activityHash: 5, values: { activityCompletions: { basic: { value: 1 } } } }] };
    if (p.includes('/Profile/')) return { characters: { data: { '2305843000000000001': { light: 500 } }, privacy: 1 } };
    return { ok: true };
}

const fakeFetch = (calls, over = () => null) => async (url, options) => {
    calls.push({ url, options });
    const o = over(url) || {};
    if (o.throws) throw o.throws;
    const body = o.body ?? { Response: answerTo(url, options), ErrorCode: 1, ErrorStatus: 'Success', ThrottleSeconds: 0, Message: 'Ok' };
    return { status: o.status || 200, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
};

async function run(over) {
    const calls = []; const lines = []; const waits = [];
    const result = await runCheck({ key: KEY, name: splitName('Sample Guardian#0042'), fetchImpl: fakeFetch(calls, over),
        print: (l) => lines.push(l), wait: async (ms) => { waits.push(ms); } });
    return { calls, text: lines.join('\n'), waits, ...result };
}

test('it asks for everything and prints fields, never a value, an id, the name or the key', async () => {
    const { calls, text, failed } = await run();
    assert.deepEqual(failed, []);
    assert.ok(calls.length > 20);
    for (const secret of SECRETS) assert.ok(!text.includes(secret), `printed: ${secret}`);
    assert.match(text, /Response\.characters\.data\.<number>\.light: integer/);
    assert.match(text, /Response\.activities\[\]\.values has: activityCompletions/);
    assert.match(text, /vendors with sales: 2190858386/);
    assert.match(text, /GET \/Destiny2\/\{membershipType\}\/Profile\/\{membershipId\}\/\?components=100,200/);
    for (const c of calls) {
        assert.ok(c.url.startsWith('https://www.bungie.net/Platform/'));
        assert.equal(c.options.headers['X-API-Key'], KEY);
        assert.equal(c.options.redirect, 'manual');
        assert.ok(c.options.method === 'GET' || /SearchDestinyPlayerByBungieName|NameV2/.test(c.url), `writes: ${c.url}`);
    }
});

test('errors are printed without their text, and a throttle is waited for', async () => {
    const { text, failed, waits } = await run((url) => {
        if (url.endsWith('/Milestones/')) return { status: 503, body: { ErrorCode: 5, ErrorStatus: 'SystemDisabled', ThrottleSeconds: 9, Message: `${KEY} said by the player` } };
        if (url.includes('UniqueWeapons')) return { throws: new TypeError(`bad header ${KEY}`) };
        if (url.endsWith('LinkedProfiles/')) return { status: 502, body: `<html>${KEY}</html>` };
        return null;
    });
    assert.match(text, /HTTP 503, ErrorCode 5 \(SystemDisabled\), ThrottleSeconds 9/);
    assert.match(text, /no answer \(TypeError\)/);
    assert.match(text, /the answer is not JSON/);
    assert.ok(waits.includes(9000));
    assert.deepEqual(failed, ['Linked profiles', 'Weapons', 'Milestones']);
    for (const secret of SECRETS) assert.ok(!text.includes(secret), `printed: ${secret}`);
});

test('a player who is not found ends in "not asked", not in calls with an empty id', async () => {
    const { calls, text, failed } = await run((url) => (url.includes('SearchDestinyPlayer')
        ? { body: { Response: [], ErrorCode: 1, ErrorStatus: 'Success', ThrottleSeconds: 0 } } : null));
    assert.match(text, /not asked: membershipType is not known/);
    assert.ok(failed.includes('Account statistics'));
    assert.ok(!calls.some((c) => /undefined|null/.test(c.url)));
});

test('shapes: optional fields, kinds, and keys that are not field names', () => {
    const lines = shapeOf({ list: [{ a: 1, b: 'x' }, { a: null }], byId: { 1: { c: '5' }, 2: { c: '' } }, 'a person said': 1 });
    assert.ok(lines.includes('Response.list[].a: integer | null'));
    assert.ok(lines.includes('Response.list[].b: string (optional)'));
    assert.ok(lines.includes('Response.byId.<number>.c: string (digits) | string (empty)'));
    assert.ok(lines.includes('Response.<other>: integer'));
});

test('names', () => {
    assert.deepEqual(splitName(' Sample Guardian#0042 '), { displayName: 'Sample Guardian', displayNameCode: 42 });
    for (const bad of ['', 'Sample', 'Sample#', '#1234', 'Sample#12345']) assert.equal(splitName(bad), null);
});
