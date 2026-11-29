/*
 * Join log invite attribution (2026-11-23, Kreator's Kingdom): members-search retried while Discord has not
 * indexed the new member, the invite-use diff against a full snapshot (codes the DB never tracked included),
 * the vanity URL, the missing-permission field, and the edit of the posted log when the answer arrives late.
 * DB-free.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import {
    lookupJoinSource, fetchJoinSourceWithRetry, JOIN_SOURCE_RETRY_DELAYS_MS,
} from '../core/join-request-tracker.js';
import {
    diffInvites, snapshotInvite, warnMissingPermission, diffAfterJoin, noteInviteDelete, _reset, _setCache,
} from '../core/invite-cache.js';
import { resolveInvite, joinMethodText, inviteFields, historyField, statusField, verificationState } from '../core/join-log-details.js';
import { _joinLogInternals } from '../core/log-manager.js';

const G = '1260412009644691558';
const U = '918451957818093609';
const INVITER = '219571917793918976';

const snap = (code, uses, extra = {}) => snapshotInvite({ code, uses, maxUses: 0, maxAge: 0, inviter: { id: INVITER, tag: 'acesquall' }, channel: { id: '42' }, ...extra });
const mapOf = (...snaps) => new Map(snaps.map(s => [s.code, s]));
const hit = { member: { user: { id: U } }, join_source_type: 5, source_invite_code: 'jHBZ7vuk8q', inviter_id: INVITER, join_source_channel_id: '42' };

beforeEach(() => _reset());

// ---------------------------------------------------------------- members-search

test('members-search: empty result is "not indexed yet", a hit is ok, 403 is forbidden', async () => {
    const guild = (impl) => ({ id: G, client: { rest: { post: impl } } });
    assert.equal((await lookupJoinSource(guild(async () => ({ members: [], total_result_count: 0 })), U)).status, 'not_indexed');
    assert.equal((await lookupJoinSource(guild(async () => ({ code: 110000, message: 'Index not yet available', retry_after: 5 })), U)).status, 'not_indexed');
    const ok = await lookupJoinSource(guild(async () => ({ members: [hit] })), U);
    assert.equal(ok.status, 'ok');
    assert.deepEqual(ok.source, { type: 5, label: 'Invite link', inviteCode: 'jHBZ7vuk8q', inviterId: INVITER, applicationId: null, channelId: '42' });
    const forbidden = await lookupJoinSource(guild(async () => { const e = new Error('Missing Permissions'); e.status = 403; e.code = 50013; throw e; }), U);
    assert.equal(forbidden.status, 'forbidden');
    const boom = await lookupJoinSource(guild(async () => { throw new Error('socket hang up'); }), U);
    assert.equal(boom.status, 'error');
});

test('retry with backoff: a member indexed late is found on the third attempt, after 2 s and 8 s waits', async () => {
    const waits = [];
    const answers = [{ status: 'not_indexed', source: null }, { status: 'not_indexed', source: null },
        { status: 'ok', source: { type: 5, inviteCode: 'jHBZ7vuk8q' } }];
    const r = await fetchJoinSourceWithRetry({ id: G }, U, {
        sleep: async ms => { waits.push(ms); }, lookup: async () => answers.shift(),
    });
    assert.equal(r.status, 'ok');
    assert.equal(r.attempts, 3);
    assert.deepEqual(waits, [2000, 8000]);
    assert.deepEqual([...JOIN_SOURCE_RETRY_DELAYS_MS], [2000, 8000, 30000]);
});

test('retry gives up after the last delay, and a 403 stops at once', async () => {
    let calls = 0;
    const never = await fetchJoinSourceWithRetry({ id: G }, U, { sleep: async () => {}, lookup: async () => { calls++; return { status: 'not_indexed', source: null }; } });
    assert.equal(never.status, 'not_indexed');
    assert.equal(calls, 4);
    calls = 0;
    const denied = await fetchJoinSourceWithRetry({ id: G }, U, { sleep: async () => {}, lookup: async () => { calls++; return { status: 'forbidden', source: null }; } });
    assert.equal(denied.status, 'forbidden');
    assert.equal(calls, 1);
});

// ---------------------------------------------------------------- invite-use diff

test('diff finds an invite the DB never tracked: the snapshot holds every live code', () => {
    // jHBZ7vuk8q existed before the bot arrived, so it never had an invite_tracking row: the old diff skipped it.
    const before = mapOf(snap('Hc9ejE7Bk', 1), snap('jHBZ7vuk8q', 1), snap('fHeHUKrme6', 5));
    const after = mapOf(snap('Hc9ejE7Bk', 1), snap('jHBZ7vuk8q', 2), snap('fHeHUKrme6', 5));
    const d = diffInvites(before, after);
    assert.equal(d.method, 'invite');
    assert.equal(d.invite.code, 'jHBZ7vuk8q');
    assert.equal(d.invite.uses, 2);
    assert.equal(d.invite.inviterId, INVITER);
});

test('diff: a code created after the snapshot (missed inviteCreate) that now has a use is the one', () => {
    const d = diffInvites(mapOf(snap('A', 3)), mapOf(snap('A', 3), snap('NEW', 1)));
    assert.equal(d.invite.code, 'NEW');
});

test('diff: a single-use invite consumed by this join (gone, or deleted just before) is attributed', () => {
    const one = snap('ONE', 0, { maxUses: 1 });
    assert.equal(diffInvites(mapOf(one, snap('A', 3)), mapOf(snap('A', 3))).invite.code, 'ONE');
    // Deleted (not used up) permanent invites are not candidates.
    assert.equal(diffInvites(mapOf(snap('P', 3)), new Map()).method, null);
    // INVITE_DELETE arrived before the join was handled.
    assert.equal(diffInvites(mapOf(snap('A', 3)), mapOf(snap('A', 3)), { deleted: mapOf(one) }).invite.code, 'ONE');
});

test('diff: two invites moving at once names both and attributes neither', () => {
    const d = diffInvites(mapOf(snap('A', 1), snap('B', 1)), mapOf(snap('A', 2), snap('B', 2)));
    assert.equal(d.method, null);
    assert.equal(d.ambiguous, true);
    assert.deepEqual(d.candidates.sort(), ['A', 'B']);
    const f = inviteFields(null, { ambiguous: d.candidates });
    assert.match(f[0].value, /several joins at once/);
});

test('vanity URL: its use count going up is "Vanity URL" with the uses', () => {
    const inv = mapOf(snap('A', 1));
    const d = diffInvites(inv, inv, { vanityBefore: { code: 'kreators', uses: 11 }, vanityAfter: { code: 'kreators', uses: 12 } });
    assert.equal(d.method, 'vanity');
    assert.equal(joinMethodText({ diff: d }), 'Vanity URL (`kreators`, 12 uses)');
    assert.equal(resolveInvite({ diff: d }), null);
    // Discord's record (type 6) still gets the uses from the snapshot.
    assert.equal(joinMethodText({ source: { type: 6, label: 'Vanity URL' }, diff: d }), 'Vanity URL (`kreators`, 12 uses)');
    // Discovery / bot adds come straight from join_source_type.
    assert.equal(joinMethodText({ source: { type: 3, label: 'Server Discovery' } }), 'Server Discovery');
});

test('diffAfterJoin against a live guild: untracked code, then the snapshot is refreshed for the next join', async () => {
    const live = { list: [{ code: 'jHBZ7vuk8q', uses: 1, maxUses: 0, maxAge: 0, inviter: { id: INVITER, tag: 'acesquall' }, channel: { id: '42' } }] };
    const guild = { id: G, name: 'Kreator', features: [], client: { user: { username: 'Guardian' } },
        invites: { fetch: async () => new Collection(live.list.map(i => [i.code, i])) } };
    _setCache(G, { seededAt: 1, invites: mapOf(snap('jHBZ7vuk8q', 1)), vanity: null, forbidden: false });
    live.list[0] = { ...live.list[0], uses: 2 };
    const d = await diffAfterJoin(guild);
    assert.equal(d.method, 'invite');
    assert.equal(d.invite.code, 'jHBZ7vuk8q');
    const again = await diffAfterJoin(guild);
    assert.equal(again.method, null, 'no second attribution from the same increment');
});

test('noteInviteDelete keeps a just-consumed single-use invite as a candidate', async () => {
    const guild = { id: G, features: [], client: {}, invites: { fetch: async () => new Collection() } };
    const one = snap('ONE', 0, { maxUses: 1 });
    _setCache(G, { seededAt: 1, invites: mapOf(one), vanity: null, forbidden: false });
    noteInviteDelete({ guild: { id: G }, code: 'ONE' });
    const d = await diffAfterJoin(guild);
    assert.equal(d.invite?.code, 'ONE');
});

// ---------------------------------------------------------------- missing permission

test('missing Manage Server: diff says forbidden, the field says why, the WARN is once a day', async () => {
    const guild = { id: G, name: 'Kreator', features: [], client: { user: { username: 'Guardian' } },
        invites: { fetch: async () => { const e = new Error('Missing Permissions'); e.status = 403; e.code = 50013; throw e; } } };
    const d = await diffAfterJoin(guild);
    assert.equal(d.forbidden, true);
    assert.equal(warnMissingPermission(guild), false, 'diffAfterJoin already warned today');
    assert.equal(warnMissingPermission({ ...guild, id: 'other' }), true);
    const f = inviteFields(null, { forbiddenBot: 'Guardian' });
    assert.equal(f.length, 1);
    assert.equal(f[0].name, 'Invite');
    assert.match(f[0].value, /Guardian lacks \*\*Manage Server\*\*/);
});

// ---------------------------------------------------------------- fields

test('invite fields: Discord\'s code wins, details come from the snapshot', () => {
    const info = resolveInvite({
        source: { type: 5, inviteCode: 'jHBZ7vuk8q', inviterId: INVITER },
        diff: { method: 'invite', invite: snap('OTHER', 4) },
        lookupInvite: code => (code === 'jHBZ7vuk8q' ? snap('jHBZ7vuk8q', 2) : null),
    });
    assert.equal(info.code, 'jHBZ7vuk8q');
    assert.equal(info.via, 'discord');
    const f = inviteFields(info);
    assert.deepEqual(f.map(x => x.name), ['Invited By', 'Invite Code', 'Invite Details']);
    assert.equal(f[0].value, `<@${INVITER}> (acesquall)`);
    assert.equal(f[1].value, '`jHBZ7vuk8q` · 2 uses');
    assert.equal(f[2].value, '<#42> · Permanent');
    const temp = inviteFields({ code: 'T', inviterId: INVITER, uses: 1, maxUses: 5, maxAge: 3600, expiresTimestamp: 1_800_000_000_000, temporary: true });
    assert.equal(temp[1].value, '`T` · 1/5');
    assert.match(temp[2].value, /Expires <t:1800000000:R> · \*\*Temporary membership\*\*/);
});

test('history, status and verification fields', () => {
    assert.equal(historyField({ joins: 1 }).value, 'First join');
    assert.match(historyField({ joins: 3, lastLeftAt: new Date(1_700_000_000_000) }).value, /^Join #3 \(rejoined 2 times\) · last left <t:1700000000:R>$/);
    const st = statusField({ guildId: G, roleIds: [G, 'r1'], pending: true, verification: 'pending' });
    assert.equal(st.value, 'Roles: <@&r1>\nRules screening: **not accepted yet**\nVerification: pending');
    assert.equal(verificationState({ enabled: true, verifiedRoleId: 'v' }, ['v']), 'verified');
    assert.equal(verificationState({ enabled: false }, []), null);
});

// ---------------------------------------------------------------- the edit path

function fakeMember() {
    const roles = new Collection([[G, {}], ['unverified', {}]]);
    const user = {
        id: U, tag: 'bisgoo.7815', username: 'bisgoo.7815', bot: false, avatar: null, flags: null,
        createdTimestamp: 1_640_000_000_000, displayAvatarURL: () => 'https://cdn.example/a.png',
    };
    const guild = { id: G, features: ['COMMUNITY'], client: { user: { username: 'Guardian' } }, members: { cache: new Collection() } };
    const member = { id: U, user, guild, joinedTimestamp: 1_795_000_000_000, joinedAt: new Date(1_795_000_000_000), pending: false, roles: { cache: roles }, toString: () => `<@${U}>` };
    return member;
}

test('late index: the posted log is edited to add the invite and inviter', async () => {
    const member = fakeMember();
    const s = { source: null, diff: { method: null, candidates: [], forbidden: false, seeded: true }, facts: { joins: 1 } };
    const first = _joinLogInternals.buildMemberJoinEmbed(member, s).embed.toJSON();
    assert.ok(!first.fields.some(f => f.name === 'Invited By'), 'nothing known at post time');

    const answers = [{ status: 'not_indexed', source: null },
        { status: 'ok', source: { type: 5, label: 'Invite link', inviteCode: 'jHBZ7vuk8q', inviterId: INVITER, channelId: '42' } }];
    const edits = [];
    const recorded = [];
    const handle = { messageId: '1574387276606087189', channelId: '1565161258632618194', action: 'memberJoin.joined' };
    const edited = await _joinLogInternals.followUpJoinLog(member, s, handle, 'not_indexed', {
        sleep: async () => {}, lookup: async () => answers.shift(),
        edit: async (g, h, embed) => { edits.push({ h, embed: embed.toJSON() }); return true; },
        record: async (m, st, inv) => { recorded.push(inv?.code); },
    });
    assert.equal(edited, true);
    assert.equal(edits.length, 1);
    assert.equal(edits[0].h.messageId, '1574387276606087189');
    const byName = Object.fromEntries(edits[0].embed.fields.map(f => [f.name, f.value]));
    assert.equal(byName['Invited By'], `<@${INVITER}>`);
    assert.equal(byName['Invite Code'], '`jHBZ7vuk8q`');
    assert.equal(byName['Join Method'], 'Invite link');
    assert.equal(byName['Invite Details'], '<#42>');
    assert.deepEqual(recorded, ['jHBZ7vuk8q']);
});

test('nothing new after the retries: no edit', async () => {
    const member = fakeMember();
    const s = { source: null, diff: { method: null, candidates: [] }, facts: { joins: 1 } };
    let edits = 0;
    const r = await _joinLogInternals.followUpJoinLog(member, s, { messageId: 'm' }, 'not_indexed', {
        sleep: async () => {}, lookup: async () => ({ status: 'not_indexed', source: null }),
        edit: async () => { edits++; return true; }, record: async () => {},
    });
    assert.equal(r, false);
    assert.equal(edits, 0);
});

test('roles given after the post (autorole, verification) are added by the settle edit', async () => {
    const member = fakeMember();
    const s = { source: { type: 5, label: 'Invite link', inviteCode: 'X', inviterId: INVITER }, diff: null, facts: { joins: 1 } };
    const later = { ...member, roles: { cache: new Collection([[G, {}], ['unverified', {}], ['member', {}]]) } };
    member.guild.members.cache.set(U, later);
    let embed = null;
    await _joinLogInternals.followUpJoinLog(member, s, { messageId: 'm' }, 'ok', {
        sleep: async () => {}, edit: async (g, h, e) => { embed = e.toJSON(); return true; }, record: async () => {},
    });
    assert.ok(embed, 'edited');
    assert.match(embed.fields.find(f => f.name === 'On Join').value, /<@&member>/);
});
