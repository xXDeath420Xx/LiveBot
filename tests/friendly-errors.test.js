import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P } from 'discord.js';
import { explainError, needsFor, failureText } from '../core/friendly-errors.js';

const CH = '123456789012345678';
function ctxWith(granted, { highest = 'CertiFried' } = {}) {
    const perms = { has: bit => granted.some(n => P[n] === bit) };
    const channel = { id: CH, permissionsFor: () => perms };
    const me = { permissions: perms, roles: { botRole: { name: highest }, highest: { name: highest } } };
    return { guild: { members: { me }, channels: { cache: new Map([[CH, channel]]) } }, channel };
}
const apiErr = (code, method, url) => Object.assign(new Error('x'), { code, method, url, status: 403 });

// The names of permissions are tested in tests/bot-permissions.test.js.
test('needsFor maps routes to what they need', () => {
    assert.equal(needsFor('POST', `https://discord.com/api/v10/channels/${CH}/messages`).action, 'post there');
    assert.equal(needsFor('POST', `/channels/${CH}/messages`).channelId, CH);
    assert.ok(needsFor('PUT', '/guilds/1/members/2/roles/3').role);
    assert.equal(needsFor('DELETE', '/guilds/1/members/2').perms[0], 'KickMembers');
    assert.equal(needsFor('DELETE', `/channels/${CH}/messages/5`).action, 'delete a message');
    assert.equal(needsFor('GET', '/users/@me'), null);
});

test('50013 posting: names the missing permissions and the channel', () => {
    const msg = explainError(apiErr(50013, 'POST', `/channels/${CH}/messages`), ctxWith(['ViewChannel', 'SendMessages', 'ReadMessageHistory']));
    assert.match(msg, /Embed Links/);
    assert.match(msg, /Attach Files/);
    assert.ok(!/Send Messages\*\*/.test(msg));
    assert.match(msg, new RegExp(`<#${CH}>`));
    assert.match(msg, /CertiFried/);
});

test('50013 on a role write with every permission: explains role order', () => {
    const msg = explainError(apiErr(50013, 'PUT', '/guilds/1/members/2/roles/3'), ctxWith(['ManageRoles']));
    assert.match(msg, /below/);
    assert.match(msg, /drag/);
});

test('50013 on a role write without Manage Roles: says so', () => {
    const msg = explainError(apiErr(50013, 'PUT', '/guilds/1/members/2/roles/3'), ctxWith([]));
    assert.match(msg, /Manage Roles/);
});

test('50001 on a channel: View Channel', () => {
    assert.match(explainError(apiErr(50001, 'POST', `/channels/${CH}/messages`), ctxWith([])), /View Channel/);
});

test('other known codes and unknown errors', () => {
    assert.match(explainError({ code: 10003 }), /no longer exists/);
    assert.match(explainError({ code: 50007 }), /DMs are closed/);
    assert.match(explainError({ status: 429 }), /rate-limiting/);
    assert.equal(explainError(new Error('boom')), null);
    assert.equal(explainError(null), null);
    assert.match(failureText(new Error('boom')), /has been logged/);
});

test('never throws on odd input', () => {
    assert.equal(typeof failureText({ code: 50013, url: 42 }, { guild: { members: {} } }), 'string');
});
