import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import express from 'express';
import pool from '../utils/db.js';
import { miniDb } from './fixtures/mini-sql.js';
import * as R from '../core/stream-requests.js';
import { getConfig, invalidateGuild, setConfig } from '../core/feature-config.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { setFeatureState } from '../core/feature-flags.js';
import { signUpStream } from '../core/stream-signup.js';
import signUpTracker from '../events/streamSignupTracker.js';
import { agreementNeeds, loadAgreementState } from '../core/settings-agreement.js';
import { _resetForTest as forgetLinkColumns } from '../core/streamer-links.js';
import { buildManageNav, PAGE_ALIASES } from '../core/manage-nav.js';
import { invalidate as forgetStaff } from '../core/protection-exempt.js';
import { invalidateStreamerBlocklist } from '../core/streamer-blocklist.js';
import { getButtonHandler, getModalHandler } from '../interactions/handlerRegistry.js';
import api from '../dashboard/routes/api/features/stream-requests.js';
import { saveFeatureConfig } from '../dashboard/routes/api/features/feature-config.js';
import { pageParts } from '../dashboard/middleware/page-parts.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';

/*
 * "Request announcements": whoever saw a request could approve it, the platform and name were typed freely and never
 * looked up, and a member with closed direct messages never heard back. There was no page for it.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001';
const [PANEL, DESK, LIVE, SECOND] = ['200000000000000001', '200000000000000002', '200000000000000003', '200000000000000004'];
const [OWNER, ANN, BEA, HELPER, MANAGER, GONE] = ['300000000000000001', '300000000000000002', '300000000000000003', '300000000000000004', '300000000000000005', '300000000000000006'];
const [HELPERS, MANAGERS] = ['400000000000000001', '400000000000000002'];
const PEOPLE = { [OWNER]: ['owner', []], [ANN]: ['ann_plays', []], [BEA]: ['bea', []], [HELPER]: ['helper', [HELPERS]], [MANAGER]: ['manager', [MANAGERS]] };
const ACCOUNTS = { ann_plays: '11', bea_streams: '12', famous: '13', blocked_one: '14' };
const find = async ({ username }) => (ACCOUNTS[username.toLowerCase()] ? { platformUserId: ACCOUNTS[username.toLowerCase()], canonicalUsername: username.toLowerCase() } : null);

let db, sent, dms, closed;
function channel(id) {
    const messages = new Map();
    return {
        id, name: `room-${id.slice(-1)}`, isTextBased: () => true, permissionsFor: () => new PermissionsBitField([P.ViewChannel, P.SendMessages, P.EmbedLinks]),
        messages: { fetch: async (m) => { if (!messages.has(m)) throw new Error('Unknown Message'); return messages.get(m); } },
        send: async (payload) => {
            const m = { id: `9${String(sent.length).padStart(17, '0')}`, channelId: id, payload, gone: false, edit: async (p) => { m.payload = { ...m.payload, ...p }; }, delete: async () => { m.gone = true; messages.delete(m.id); } };
            messages.set(m.id, m);
            sent.push(m);
            return m;
        },
    };
}
let guild;
function build() {
    const channels = new Map([PANEL, DESK, LIVE, SECOND].map((id) => [id, channel(id)]));
    const member = (id) => ({ id, user: { id, username: PEOPLE[id][0] }, displayName: PEOPLE[id][0], permissions: new PermissionsBitField([]), roles: { cache: new Collection(PEOPLE[id][1].map((r) => [r, { id: r }])), highest: { position: 1 } }, get guild() { return guild; } });
    guild = {
        id: G, name: 'Maple Hollow', ownerId: OWNER,
        channels: { cache: channels, fetch: async () => null },
        members: { me: {}, fetch: async (id) => { if (!PEOPLE[id]) throw Object.assign(new Error('Unknown Member'), { code: 10007 }); return member(id); } },
    };
    guild.client = { users: { fetch: async (id) => ({ id, send: async (p) => { if (closed.has(id)) throw Object.assign(new Error('Cannot send messages to this user'), { code: 50007 }); dms.push([id, p]); return {}; } }) } };
    globalThis.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, guild]]) } }) };
}
test.beforeEach(() => {
    db = miniDb({
        guild_feature_config: [], stream_requests: [], stream_request_panels: [], protection_allowlist: [{ guild_id: G, kind: 'manager', target_id: MANAGERS }],
        streamers: [{ streamer_id: 3, platform: 'twitch', platform_user_id: '13', username: 'famous', discord_user_id: '399999999999999999', discord_link_source: null, profile_image_url: null }],
        subscriptions: [], guilds: [], live_announcements: [], guild_streamer_blocklist: [{ id: 1, guild_id: G, platform: 'twitch', platform_user_id: '14', username: 'blocked_one' }], global_streamer_blocklist: [],
        stream_signup_config: [], user_levels: [], dashboard_changes: [], self_promo_config: [{ guild_id: G, enabled: 1 }], guild_streamer_auto_track: [], guild_feature_flags: [],
    }, {
        ids: { stream_requests: 'id', streamers: 'streamer_id', subscriptions: 'subscription_id' }, keys: { guild_feature_config: ['guild_id', 'feature_key'], stream_request_panels: ['guild_id'] },
        defaults: { stream_requests: { status: 'open', answered: 0, decided_by: null, reason: null, card_message_id: null, doubt: null, announce_channel_id: null }, subscriptions: { paused: 0, departed_reason: null, departed_at: null, linked_user_id: null, link_source: null, tracking_origin: 'unknown' }, streamers: { discord_user_id: null, discord_link_source: null } },
    });
    db.on(/^SHOW COLUMNS FROM subscriptions/, () => [{ Field: 'linked_user_id' }]);
    forgetLinkColumns();
    pool.execute = db.execute; pool.query = db.query;
    [sent, dms, closed] = [[], [], new Set()];
    build();
    invalidateGuild(G); forgetStaff(G); invalidateStreamerBlocklist();
});
const switchOn = (more = {}) => setConfig(R.FEATURE, G, { enabled: 1, panel_channel_id: PANEL, requests_channel_id: DESK, ...more });
const asks = (id, link, note) => R.ask({ guild, user: { id, username: PEOPLE[id]?.[0] || 'gone' }, link, note }, { find });
const text = (m) => JSON.stringify(m.payload.embeds?.[0]?.toJSON?.() ?? '');
const row = (id) => db.tables.stream_requests.find((r) => r.id === id);

test('off until somebody switches it on; then one message with the button, which follows the settings', async () => {
    assert.match((await asks(ANN, 'https://twitch.tv/ann_plays')).text, /does not take requests/);
    assert.equal(await R.syncPanel(G), '');
    assert.equal(sent.length, 0);

    await setConfig(R.FEATURE, G, { enabled: 1 });
    assert.match(await R.syncPanel(G), /Choose a channel for the button/);
    await switchOn();
    assert.match(await R.syncPanel(G), /is in #room-1/);
    assert.equal(await R.syncPanel(G), '', 'saved again: the same message');
    assert.equal(sent.length, 1);
    await setConfig(R.FEATURE, G, { panel_channel_id: SECOND });
    await R.syncPanel(G);
    assert.deepEqual(sent.map((m) => [m.channelId, m.gone]), [[PANEL, true], [SECOND, false]]);
    await setConfig(R.FEATURE, G, { enabled: 0 });
    assert.match(await R.syncPanel(G), /taken down/);
    assert.ok(sent.every((m) => m.gone));
});

test('a request is looked up, saved and shown to staff; one that cannot work is answered at once', async () => {
    await switchOn({ ping_role_id: HELPERS });
    const r = await asks(ANN, 'twitch.tv/Ann_Plays', 'Mondays @everyone **hi**');
    assert.ok(r.ok);
    const [card] = sent;
    assert.equal(card.channelId, DESK);
    assert.deepEqual(card.payload.allowedMentions, { parse: [], roles: [HELPERS] });
    assert.match(text(card), /asks for \*\*\[ann\\\\_plays\]\(https:\/\/twitch\.tv\/ann_plays\)\*\* on Twitch/);
    assert.match(text(card), /\\\\\*\\\\\*hi/, 'their note is only text');
    assert.doesNotMatch(text(card), /does not look like/);
    assert.equal(card.payload.components[0].components.length, 2);

    const why = async (id, link) => (await asks(id, link)).text;
    assert.match(await why(ANN, 'https://twitch.tv/bea_streams'), /still with staff/, 'one open request per platform');
    assert.match(await why(BEA, 'https://twitch.tv/nobody_there'), /did not show a channel/);
    assert.match(await why(BEA, 'https://twitch.tv/blocked_one'), /does not announce that channel/);
    db.tables.guild_streamer_blocklist[0].streamer_discord_id = BEA;
    invalidateStreamerBlocklist();
    assert.match(await why(BEA, 'https://twitch.tv/bea_streams'), /does not announce that channel/, 'a blocked member, whatever channel they name');
    delete db.tables.guild_streamer_blocklist[0].streamer_discord_id;
    invalidateStreamerBlocklist();
    assert.match(await why(BEA, 'https://rumble.com/c/bea'), /Rumble/);
    assert.match(await why(BEA, 'come and watch me'), /not a link to a channel/);
    assert.equal(db.tables.stream_requests.length, 1);
    await asks(BEA, 'https://twitch.tv/famous');
    assert.match(text(sent[1]), /does not look like the name of the channel/, 'staff are told to check');
});

test('only staff may answer: whoever manages the server, a bot manager, and the roles the server chose', async () => {
    await switchOn();
    assert.match(await R.whyNotAnswer(guild, ANN), /Only staff can answer/);
    assert.match(await R.whyNotAnswer(guild, HELPER), /Only staff can answer/);
    assert.equal(await R.whyNotAnswer(guild, OWNER), null);
    assert.equal(await R.whyNotAnswer(guild, MANAGER), null);
    await setConfig(R.FEATURE, G, { approver_roles: JSON.stringify([HELPERS]) });
    assert.equal(await R.whyNotAnswer(guild, HELPER), null);
    assert.match(await R.whyNotAnswer(guild, GONE), /not in this server/);
});

test('approved: on the list, the message says who did it, and the member is told', async () => {
    await switchOn({ announce_channel_id: LIVE });
    const { id } = await asks(ANN, 'https://www.twitch.tv/ann_plays');
    const said = await R.answer({ guild, id, approve: true, by: MANAGER });
    assert.match(said.text, /on the streamer list now\. They got a direct message/);
    const [sub] = db.tables.subscriptions;
    const streamer = db.tables.streamers.find((s) => s.streamer_id === sub.streamer_id);
    assert.deepEqual([streamer.username, sub.announcement_channel_id, sub.linked_user_id, sub.link_source], ['ann_plays', LIVE, ANN, 'staff']);
    assert.equal(streamer.discord_user_id, null, 'who it is counts in this server; the row every server shares says nothing');
    assert.match(text(sent[0]), new RegExp(`Approved by <@${MANAGER}>`));
    assert.deepEqual(sent[0].payload.components, []);
    assert.match(JSON.stringify(dms[0][1].embeds[0].toJSON()), /Maple Hollow.*posts when \*\*ann\\\\_plays\*\* on Twitch goes live/);
    const again = await R.answer({ guild, id, approve: false, by: OWNER });
    assert.match(again.text, /approved already/);
    assert.equal(db.tables.subscriptions.length, 1);
    assert.match((await asks(ANN, 'https://twitch.tv/ann_plays')).text, /announced here already/);
});

test('whose channel it is: a sign-in beats every request, this server\'s own link is for staff to judge', async () => {
    await switchOn();
    const other = '399999999999999999';
    const { id } = await asks(BEA, 'https://twitch.tv/famous');
    await R.answer({ guild, id, approve: true, by: OWNER });
    const [sub] = db.tables.subscriptions;
    assert.deepEqual([sub.linked_user_id, db.tables.streamers[0].discord_user_id], [BEA, other], 'linked here; what other servers see stays');

    // Off the list, and linked to somebody else here: staff are told, and approving moves the link.
    Object.assign(sub, { paused: 1, departed_reason: 'manual', linked_user_id: other, link_source: 'staff' });
    const again = await asks(BEA, 'https://twitch.tv/famous');
    assert.match(text(sent[1]), /linked to another member here/);
    await R.answer({ guild, id: again.id, approve: true, by: OWNER });
    assert.deepEqual([sub.paused, sub.departed_reason, sub.linked_user_id, db.tables.subscriptions.length], [0, null, BEA, 1]);

    Object.assign(sub, { paused: 1 });
    Object.assign(db.tables.streamers[0], { discord_link_source: 'signin' });
    assert.match((await asks(BEA, 'https://twitch.tv/famous')).text, /Somebody else has signed in to \*\*famous\*\* on Twitch/);
    db.tables.streamers[0].discord_user_id = BEA;
    assert.ok((await asks(BEA, 'https://twitch.tv/famous')).ok, 'their own sign-in');
});

test('a YouTube channel goes by its id with the handle as its name, whatever way its link is written', async (t) => {
    await switchOn();
    const uc = `UC${'a'.repeat(22)}`;
    const real = globalThis.fetch;
    process.env.YOUTUBE_API_KEY = 'made-up-key';
    t.after(() => { globalThis.fetch = real; delete process.env.YOUTUBE_API_KEY; });
    const pages = [];
    globalThis.fetch = async (url) => (String(url).startsWith('https://www.googleapis.com/') ? { ok: true, json: async () => ({ items: [{ id: uc, snippet: { customUrl: '@annvids' } }] }) }
        : (pages.push(String(url)), { ok: true, status: 200, headers: new Headers(), text: async () => `"externalId":"${uc}"` }));
    const ask = (id) => R.ask({ guild, user: { id, username: PEOPLE[id][0] }, link: 'https://www.youtube.com/c/OldAddress' });
    const { id } = await ask(ANN);
    assert.deepEqual(pages, ['https://www.youtube.com/c/OldAddress'], 'the address as it was given');
    assert.deepEqual([row(id).platform_user_id, row(id).username], [uc, 'annvids']);
    db.tables.streamers.push({ streamer_id: 9, platform: 'youtube', platform_user_id: 'annvids', username: 'annvids', discord_user_id: null, discord_link_source: null });
    db.tables.subscriptions.push({ subscription_id: 9, guild_id: G, streamer_id: 9, paused: 0, departed_reason: null, linked_user_id: null });
    assert.match((await ask(BEA)).text, /announced here already/, 'also when it was added by its handle');
});

test('refused, with closed direct messages: the button shows the answer once, then the form again', async () => {
    await switchOn();
    closed.add(ANN);
    const { id } = await asks(ANN, 'https://twitch.tv/ann_plays');
    assert.match((await R.answer({ guild, id, approve: false, by: OWNER, reason: 'Stream a month first' })).text, /when they press the button again/);
    assert.match(text(sent[0]), /Refused by .*Stream a month first/);
    const press = async (customId) => { const out = {}; await getButtonHandler(customId)({ customId, guildId: G, guild, user: { id: ANN }, reply: async (p) => { out.reply = p; }, showModal: async (m) => { out.modal = m.toJSON().title; } }); return out; };
    const first = await press('stream_request_open');
    assert.match(JSON.stringify(first.reply.embeds[0].toJSON()), /Staff wrote: Stream a month first/);
    assert.equal(first.reply.ephemeral, true);
    assert.equal((await press('stream_request_open')).modal, 'Get your stream announced');
    assert.equal(db.tables.subscriptions.length, 0);
});

test('somebody who left is not followed, and the request is closed', async () => {
    await switchOn();
    const { id } = await asks(GONE, 'https://twitch.tv/ann_plays');
    const said = await R.answer({ guild, id, approve: true, by: OWNER });
    assert.match(said.text, /not in this server any more/);
    assert.deepEqual([row(id).status, db.tables.subscriptions.length, dms.length], ['refused', 0, 0]);
});

/** One press or form, through the registry the bot uses. */
async function press(customId, userId, { fields = {}, message = { id: '800000000000000001', embeds: [], edit: async () => {} } } = {}) {
    const out = { said: [] };
    const i = {
        customId, guildId: G, guild, channelId: PANEL, message, deferred: false, replied: false, user: { id: userId }, member: await guild.members.fetch(userId),
        fields: { getTextInputValue: (k) => fields[k] || '' }, deferReply: async () => { i.deferred = true; },
        reply: async (p) => { i.replied = true; out.said.push(p.content ?? p); }, editReply: async (p) => { out.said.push(p.content ?? p); }, showModal: async (m) => { out.modal = m.toJSON(); },
    };
    await (getButtonHandler(customId) || getModalHandler(customId))(i);
    return out;
}

test('the buttons in Discord ask who is pressing, every time', async () => {
    await switchOn();
    const { id } = await asks(ANN, 'https://twitch.tv/ann_plays');
    for (const button of [`stream_request_yes:${id}`, `stream_request_no:${id}`, `stream_request_why:${id}`]) {
        const out = await press(button, BEA);
        assert.match(out.said[0], /Only staff can answer/, button);
        assert.equal(out.modal, undefined);
    }
    assert.equal(row(id).status, 'open');
    assert.equal((await press(`stream_request_no:${id}`, OWNER)).modal.custom_id, `stream_request_why:${id}`);
    assert.match((await press(`stream_request_why:${id}`, OWNER, { fields: { reason: 'no' } })).said[0], /was refused/);
});

test('a button posted before this page existed still works, and its server is taken over once', async () => {
    const out = await press(`request_announcement_button_${DESK}`, ANN);
    assert.equal(out.modal.custom_id, 'stream_request_form');
    assert.deepEqual(await R.settingsOf(G), { on: true, panelChannel: PANEL, requestsChannel: DESK, announceChannel: null, roles: [], pingRole: null });
    assert.equal(db.tables.stream_request_panels[0].message_id, '800000000000000001');
    await setConfig(R.FEATURE, G, { enabled: 0 });
    assert.match((await press(`request_announcement_button_${DESK}`, ANN)).said[0], /does not take requests/, 'switched off stays off');
});

test('a server whose button is from before is told that moderators need their role, until somebody saved the settings', async () => {
    const attention = async () => agreementNeeds(await loadAgreementState(G, async (sql, params) => (/stream_request_panels/.test(sql) ? (await db.execute(sql, params))[0] : []))).filter((n) => n.key === 'setup:stream-requests:approvers');
    await switchOn();
    await R.syncPanel(G);
    assert.deepEqual([await R.approversUnseen(G), await attention()], [false, []], 'a new button: nothing to say');

    db.tables.stream_request_panels = []; db.tables.guild_feature_config = []; invalidateGuild(G);
    await press(`request_announcement_button_${DESK}`, ANN);
    assert.equal(await R.approversUnseen(G), true);
    const [need] = await attention();
    assert.equal(need.page, 'stream-signup');
    assert.match(need.fix, /^Moderators can approve again once you add their role/);
    assert.match(await R.switchOn(G, { panelChannelId: SECOND, requestsChannelId: DESK }), /in #room-4\. Moderators can approve again once you add their role/, 'the command says it too, and does not count as having looked');
    await setFeatureState(G, 'stream_requests', false);
    await setFeatureState(G, 'stream_requests', true);
    assert.equal(await R.approversUnseen(G), true, 'nor does moving the button, or switching it off and on in the catalog');
    const saved = await saveFeatureConfig(G, R.FEATURE, { enabled: true, panel_channel_id: SECOND, requests_channel_id: DESK, approver_roles: [HELPERS] }, { user: { id: OWNER } });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.deepEqual([await R.approversUnseen(G), await attention(), (await R.settingsOf(G)).roles], [false, [], [HELPERS]]);
});

test('the migration marks the servers that used the command, and works without a record of it', async () => {
    const { up } = await import('../migrations/715_stream_requests.js');
    const ran = [];
    await up({ query: async (sql) => { ran.push(sql.replace(/\s+/g, ' ').trim()); if (/command_usage_daily|data_retention_policy/.test(sql)) throw Object.assign(new Error('no such table'), { code: 'ER_NO_SUCH_TABLE' }); } });
    assert.equal(ran.length, 4);
    assert.match(ran[2], /^INSERT IGNORE INTO stream_request_panels \(guild_id, from_before\) SELECT DISTINCT guild_id, 1 FROM command_usage_daily WHERE path = 'admin setup-requests'/);
});

const oldPost = (platform, username, link, id = '800000000000000002') => {
    const m = { id, edits: [], edit: async (p) => { m.edits.push(p); }, embeds: [{ fields: [{ name: '📺 Platform', value: platform }, { name: '👤 Username', value: username }, { name: '🔗 Link', value: link }, { name: '📝 Additional Info', value: 'None provided' }] }] };
    return m;
};

test('two people answer in the same moment: one answer counts, the member hears it once', async () => {
    await switchOn({ announce_channel_id: LIVE });
    const { id } = await asks(ANN, 'https://www.twitch.tv/ann_plays');
    const said = await Promise.all([R.answer({ guild, id, approve: true, by: MANAGER }), R.answer({ guild, id, approve: false, by: OWNER })]);
    assert.equal(said.filter((a) => a.ok).length, 1);
    assert.equal(dms.length, 1);

    const message = oldPost('Twitch', 'bea_streams', 'https://twitch.tv/bea_streams');
    await Promise.all([OWNER, MANAGER].map((by) => press(`deny_announcement_${BEA}`, by, { message })));
    assert.equal(db.tables.stream_requests.filter((r) => r.user_id === BEA).length, 1, 'a message from before is filed once');
});

test('an old request is looked for by its link, or by what was typed', async () => {
    const uc = `UC${'a'.repeat(22)}`;
    const known = { 'twitch:some_name': '1', 'kick:other-name': '2', 'youtube:tuber': uc };
    let asked = [], n = 0;
    const old = async (platform, username, link) => {
        const id = await R.importOldRequest(G, { userId: ANN, platform, username, link, messageId: `80000000000000001${n++}`, approve: true },
            { find: async (g) => { asked.push(`${g.platform}:${g.username}`); const found = known[`${g.platform}:${g.username.toLowerCase()}`]; return found ? { platformUserId: found, canonicalUsername: g.username } : null; } });
        return id && [row(id).platform, row(id).platform_user_id];
    };
    assert.deepEqual(await old('Twitch', 'My Channel!', 'https://www.twitch.tv/some_name?x=1'), ['twitch', '1'], 'the link counts, not the display name');
    assert.deepEqual(await old('twitch.tv', '@some_name', 'see my profile'), ['twitch', '1'], 'a name with an underscore, no usable link');
    assert.deepEqual(await old('Kick', 'other-name', 'https://kick.com/typo'), ['kick', '2'], 'a link to nobody: the typed name');
    assert.deepEqual(await old('Kick', 'https://kick.com/other-name', '-'), ['kick', '2'], 'the link in the wrong box');
    assert.deepEqual(await old('YouTube', 'Some Title', 'https://www.youtube.com/@tuber'), ['youtube', uc]);
    asked = [];
    assert.equal(await old('Some site', 'name', 'https://example.com/name'), null);
    assert.deepEqual(asked, [], 'nothing to look up');
});

test('an old Approve button is for staff too, and approves only a channel that is found; an old Deny always works', async () => {
    await switchOn();
    const message = oldPost('Twitch', 'ann_plays', 'https://twitch.tv/ann_plays');
    assert.match((await press(`approve_announcement_${ANN}`, BEA, { message })).said[0], /Only staff/);
    const lost = oldPost('Myspace', 'ann', 'https://example.com/ann', '800000000000000003');
    assert.match((await press(`approve_announcement_${ANN}`, OWNER, { message: lost })).said[0], /was not found, or its site did not answer/);
    assert.deepEqual([lost.edits, db.tables.stream_requests, db.tables.subscriptions], [[], [], []], 'it stays open');
    assert.match((await press(`deny_announcement_${ANN}`, OWNER, { message: lost })).said[0], /\*\*ann\*\* on unknown was refused/);
    assert.match(JSON.stringify(dms[0][1].embeds[0].toJSON()), /was not accepted/);

    const i = { customId: `approve_announcement_${ANN}`, guildId: G, guild, channelId: DESK, message, deferred: false, replied: false, user: { id: OWNER }, member: await guild.members.fetch(OWNER), said: [], deferReply: async () => { i.deferred = true; }, editReply: async (p) => { i.said.push(p.content ?? p); }, reply: async (p) => { i.said.push(p.content ?? p); } };
    await getButtonHandler(i.customId)(i, { find });
    assert.match(i.said[0], /on the streamer list now/);
    assert.deepEqual([db.tables.subscriptions[0].linked_user_id, dms.length], [ANN, 2]);
});

test('the catalog switches it on only when both channels are chosen, and takes the button down again', async () => {
    const early = await setFeatureState(G, 'stream_requests', true);
    assert.deepEqual([early.ok, early.needsSetup], [false, true]);
    await setConfig(R.FEATURE, G, { panel_channel_id: PANEL, requests_channel_id: DESK });
    assert.equal((await setFeatureState(G, 'stream_requests', true)).ok, true);
    assert.equal(sent.length, 1);
    await setFeatureState(G, 'stream_requests', false);
    assert.equal(sent[0].gone, true);
});

test('the older sign-up form asks for the level the server set, not for level 3', async () => {
    db.tables.stream_signup_config.push({ guild_id: G, stream_signup_channel_id: PANEL, stream_announcement_channel_id: LIVE, level_gate: 1 });
    db.tables.user_levels.push({ guild_id: G, user_id: ANN, level: 1 }, { guild_id: G, user_id: BEA, level: 0 });
    const fields = { platform: 'youtube', username: 'ann_plays' };   // a YouTube name is its own id here: nothing is looked up
    assert.match((await press('stream_signup_submit', BEA, { fields })).said[0], /no longer meet the level/);
    assert.match((await press('stream_signup_submit', ANN, { fields })).said[0], /in the shoutout rotation/);
    assert.equal(db.tables.subscriptions.length, 1);
});

test('it is a part of the Streamer sign-up page, not a page of its own', () => {
    const pages = buildManageNav(FEATURE_SPECS).flatMap((s) => s.items.map((i) => i.page));
    assert.ok(pages.includes('stream-signup') && !pages.includes('stream-requests'));
    assert.equal(PAGE_ALIASES['stream-requests'], 'stream-signup');
    assert.equal(FEATURE_SPECS['stream-requests'].fields[0].default, false);
    // ?page=stream-requests (a link from the catalog or the change history) goes to its section of that page.
    const open = (page) => { const out = { next: 0 }; pageParts()({ query: { page }, params: { guildId: G }, originalUrl: `/manage/${G}?page=${page}&tab=1` }, { redirect: (_, to) => { out.to = to; } }, () => { out.next++; }); return out; };
    assert.deepEqual(open('stream-requests'), { next: 0, to: `/manage/${G}?page=stream-signup&tab=1#cfk-stream-requests` });
    assert.deepEqual([open('stream-signup'), open('constructor'), open('')], [{ next: 1 }, { next: 1 }, { next: 1 }]);
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
    assert.match(engine.renderFile(path.join(views, 'partials/manage/feature-config.ejs'), { guild: { id: G, name: 'Maple Hollow' }, channels: [], roles: [], featureKey: 'stream-signup', featureConfigSpecs: FEATURE_SPECS }), /id="cfk-stream-requests"/);
});

test('the page\'s API lists what waits, answers by the same rule, and speaks without Discord marks', async (t) => {
    await switchOn();
    const { id } = await asks(ANN, 'https://twitch.tv/ann_plays', 'note');
    const app = express();
    let who = ANN;
    app.use(express.json());
    app.use('/g/:guildId', (req, _res, next) => { req.user = { id: who }; req.guildObject = guild; next(); }, api);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => server.close());
    const call = async (method, p, body) => (await fetch(`http://127.0.0.1:${server.address().port}/g/${G}${p}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json();
    const seen = await call('GET', '/');
    assert.deepEqual(seen.open.map((r) => [r.username, r.site, r.note, r.user_id]), [['ann_plays', 'Twitch', 'note', ANN]]);
    assert.deepEqual([seen.ways, seen.approversUnseen], [{ signup: false, promo: true, auto: false }, false]);
    assert.match((await call('POST', `/${id}/answer`, { approve: true })).error, /Only staff/);
    who = MANAGER;
    assert.equal((await call('POST', `/${id}/answer`, { approve: true })).message, 'ann_plays on Twitch is on the streamer list now. They got a direct message.');
    assert.equal((await call('POST', `/${id}/answer`, { approve: true })).error, 'This request was approved already.');
    assert.deepEqual((await call('GET', '/')).answered.map((r) => r.status), ['approved']);
});

test('the page part: every control has a label, and saving sends every setting', async () => {
    const { parseHTML } = await import('linkedom');
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sr-')), 'p.ejs');
    fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/_stream-requests'))}) %>`);
    const html = engine.renderFile(file, { guild: { id: G }, channels: [{ id: PANEL, name: 'ask', type: 0 }, { id: DESK, name: 'desk', type: 0 }], roles: [{ id: HELPERS, name: 'Helpers' }] });
    const { document, window } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    assert.doesNotMatch(html, /undefined/);
    for (const c of document.querySelectorAll('input, select, textarea')) assert.ok(document.querySelector(`label[for="${c.id}"]`), c.id);

    // As a browser does: a select has a value, an option is chosen or not.
    Object.defineProperty(Object.getPrototypeOf(document.createElement('select')), 'value', { configurable: true, get() { return this.v ?? ''; }, set(v) { this.v = v; } });
    const sentBodies = [];
    const answers = {
        'GET /feature-config/stream-requests': { config: { enabled: 1, panel_channel_id: PANEL, requests_channel_id: DESK, approver_roles: JSON.stringify([HELPERS]) } },
        'GET /stream-requests': { open: [{ id: 5, user_id: ANN, platform: 'twitch', site: 'Twitch', username: 'ann_plays', url: 'https://twitch.tv/ann_plays', note: '<b>x</b>', doubt: 'Check that it is theirs.', at: '2026-12-29T10:00:00Z', status: 'open' }], answered: [{ id: 4, user_id: BEA, platform: 'kick', site: 'Kick', username: 'bea', url: null, note: null, doubt: null, at: '2026-12-20T10:00:00Z', status: 'refused', reason: 'Not now', decided_by: MANAGER }], approversUnseen: true, ways: { signup: false, promo: true, auto: null } },
        'PUT /feature-config/stream-requests': { message: 'Stream requests updated. The message with the button is in #ask.' }, 'POST /stream-requests/5/answer': { message: 'ok' },
    };
    const script = [...document.querySelectorAll('script')].map((s) => s.textContent).find((s) => s.includes('/stream-requests'));
    vm.runInNewContext(script, { document, window, Event: window.Event, fetch: async (url, o) => { const key = `${o.method} ${url.replace(`/api/guilds/${G}`, '')}`; if (o.method !== 'GET') sentBodies.push([key, JSON.parse(o.body)]); return { ok: true, json: async () => answers[key] }; } });
    const wait = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
    await wait();
    const $ = (id) => document.getElementById(`cfk-sr-${id}`);
    assert.match($('open').textContent, /ann_plays on Twitch, asked by .*<b>x<\/b>.*Check that it is theirs\./s);
    assert.equal($('before-desc').hidden, false, 'moderators need their role here');
    assert.match($('done').textContent, /bea on Kick, asked by .*refused \u00b7 Not now \u00b7 by/s);
    assert.equal($('done').querySelector('p [data-user-id]').getAttribute('data-user-id'), MANAGER, 'who answered');
    assert.deepEqual([...$('open').querySelectorAll('button')].map((b) => b.getAttribute('aria-label')), ['Approve: ann_plays on Twitch', 'Refuse: ann_plays on Twitch', 'Refuse request: ann_plays on Twitch']);
    assert.match($('ways').textContent, /Self-promo.*On.*Auto-track.*Unknown/s);
    $('save').dispatchEvent(new window.Event('click'));
    await wait();
    assert.deepEqual(Object.keys(sentBodies[0][1]).sort(), FEATURE_SPECS['stream-requests'].fields.map((f) => f.key).sort());
    assert.deepEqual([sentBodies[0][1].approver_roles, sentBodies[0][1].panel_channel_id], [[HELPERS], PANEL]);
    assert.equal($('status').textContent, 'Saved. The message with the button is in #ask.');
    [...$('open').querySelectorAll('button')].find((b) => b.textContent === 'Approve').dispatchEvent(new window.Event('click'));
    await wait();
    assert.deepEqual(sentBodies[1], ['POST /stream-requests/5/answer', { approve: true }]);
});

// ── sign-ups that wait for a check (core/stream-signup.js, migration 791) ──
/** Rows, and none where this small database has no such table, as in core/perm-drift.js. */
const orNothing = async (sql, p) => { try { return (await pool.execute(sql, p))[0]; } catch { return []; } };
let signIns = [];
const checkOn = (on = 1) => {
    signIns = [];
    db.on(/FROM twitch_oauth_accounts/, () => signIns);
    db.on(/FROM (community_twitch_links WHERE link_source = 'oauth'|stream_platform_accounts|stream_bot_twitch_grants)/, () => []);
    db.tables.stream_signup_config = [{ guild_id: G, stream_announcement_channel_id: LIVE, level_gate: 0, check_owner: on }];
};
const signUp = async (id, username) => signUpStream({ guildId: G, userId: id, platform: 'twitch', identity: await find({ username }), channelId: LIVE, guild, member: { user: { id, username: PEOPLE[id][0] }, displayName: PEOPLE[id][0] } });
const followed = () => db.tables.subscriptions.map((s) => [s.streamer_id, s.announcement_channel_id, Number(s.paused), s.link_source]);

test('sign-up without the check, and before the migration: every link is taken at once, as it was', async () => {
    for (const config of [0, null]) {
        checkOn(config);
        db.tables.subscriptions.length = 0;
        assert.deepEqual(await signUp(ANN, 'famous'), { ok: true, added: true });
        assert.equal(followed().length, 1);
    }
    const real = pool.execute;
    db.tables.subscriptions.length = 0;
    checkOn();
    pool.execute = async (sql, p) => { if (/SELECT check_owner/.test(sql)) throw Object.assign(new Error("Unknown column 'check_owner'"), { code: 'ER_BAD_FIELD_ERROR' }); return real(sql, p); };
    assert.equal((await signUp(ANN, 'famous')).added, true);
    assert.equal(db.tables.stream_requests.length, 0);
});

test('sign-up with the check: a channel the member signed in to is taken at once, any other waits for staff', async () => {
    checkOn();
    signIns = [{ platform: 'twitch', account_id: '11', login: 'ann_plays', user_id: ANN, signed_in: new Date() }];
    assert.deepEqual(await signUp(ANN, 'ann_plays'), { ok: true, added: true });
    assert.match((await signUp(BEA, 'ann_plays')).text, /Somebody else has signed in to \*\*ann_plays\*\*/);
    assert.equal(db.tables.stream_requests.length, 0, 'nothing for staff to decide');
    const r = await signUp(BEA, 'bea_streams');
    assert.deepEqual([r.ok, r.waiting, r.added], [true, true, undefined]);
    assert.match(r.text, /Staff check that \*\*bea.*streams\*\* on Twitch is yours before it is announced\. .*\/link\/twitch$/);
    assert.equal(followed().length, 1, 'nothing is announced yet');
    assert.equal(sent.length, 0, 'no channel for requests is chosen: it waits on the page');
    const need = async () => agreementNeeds({ levelingOn: true, ...(await loadAgreementState(G, orNothing)) }).find((n) => n.key === 'setup:stream-signup:waiting');
    assert.match((await need()).text, /^1 sign-up waits for staff/);
    const [open] = (await R.listRequests(G)).open;
    assert.deepEqual([open.signup, open.username], [true, 'bea_streams']);
    const second = await signUp(BEA, 'famous');
    assert.match(second.text, /still with staff/);
    assert.equal(second.waiting, false, 'nobody will answer this one, so its message does not stay with an hourglass');
    assert.equal((await signUp(BEA, 'bea_streams')).waiting, true, 'the same channel again still waits');
    assert.equal(db.tables.stream_requests.length, 1);

    const said = await R.answer({ guild, id: open.id, approve: true, by: OWNER });
    assert.ok(said.ok);
    assert.deepEqual(followed().at(-1).slice(1), [LIVE, 0, 'staff'], 'announced where the sign-up says, though requests are off');
    assert.match(JSON.stringify(dms.at(-1)), /announced from now on/);
    assert.equal(await need(), undefined);
});

test('a sign-up that waits is shown where staff see requests, with who and why', async () => {
    checkOn();
    await setConfig(R.FEATURE, G, { enabled: 0, requests_channel_id: DESK, announce_channel_id: SECOND });
    await signUp(ANN, 'famous');
    assert.equal(sent[0].channelId, DESK);
    assert.match(text(sent[0]), /used the sign-up channel, and the bot does not know yet that this channel is theirs\. Once approved it is announced in <#200000000000000003>, or where you have it already/);
    assert.match(text(sent[0]), /does not look like the name of the channel/);
    const state = await loadAgreementState(G, orNothing);
    assert.equal(Number(state.signUpsWaiting), 0, 'staff see it in Discord already');
    await R.answer({ guild, id: 1, approve: false, by: OWNER });
    assert.deepEqual(followed(), []);
});

test('with the check, what is known here stays as it was: linked, linked to somebody else, taken off, signed in by somebody else', async () => {
    checkOn();
    db.tables.streamers[0].discord_user_id = null;
    const sub = (more) => { db.tables.subscriptions = [{ subscription_id: 1, guild_id: G, streamer_id: 3, announcement_channel_id: SECOND, paused: 0, departed_reason: null, departed_at: null, linked_user_id: null, link_source: null, tracking_origin: null, ...more }]; };
    sub({ linked_user_id: ANN, link_source: 'staff' });
    assert.match((await signUp(ANN, 'famous')).text, /already follows/);
    assert.match((await signUp(BEA, 'famous')).text, /already linked to another member/);
    sub({ departed_reason: 'manual', paused: 1 });
    assert.match((await signUp(ANN, 'famous')).text, /taken off the list/);
    assert.equal(db.tables.stream_requests.length, 0);
    sub({});
    assert.equal((await signUp(ANN, 'famous')).waiting, true, 'followed, but whose it is nobody said');
    const yes = await R.answer({ guild, id: db.tables.stream_requests[0].id, approve: true, by: OWNER });
    assert.ok(yes.ok, yes.text);
    assert.deepEqual(followed(), [[3, SECOND, 0, 'staff']], 'it stays in the channel staff chose');
    Object.assign(db.tables.streamers[0], { discord_link_source: 'signin', discord_user_id: ANN });
    db.tables.subscriptions = [];
    assert.match((await signUp(BEA, 'famous')).text, /Somebody else has signed in/);
});

test('the sign-up channel: a link that waits stays, is marked, and the member is told', async () => {
    checkOn();
    const did = [];
    db.tables.stream_signup_config[0].stream_signup_channel_id = PANEL;
    const { default: identities } = await import('../utils/platforms/resolve-identity.js').then((m) => ({ default: m }));
    assert.equal(typeof identities.resolveStreamerIdentity, 'function');
    const src = fs.readFileSync(path.join(root, 'events/streamSignupTracker.js'), 'utf8');
    const from = src.indexOf('if (done.waiting)'), stop = src.indexOf('if (!done.ok)');
    assert.ok(from > 0 && from < stop, 'asked before a refusal, which deletes the message');
    const run = vm.runInNewContext(`(async (done, message) => { ${src.slice(from, stop)} return 'went on'; })`);
    const message = { guild: { name: 'Maple Hollow' }, react: async (e) => { did.push(e); }, author: { send: async (t) => { did.push(t); } } };
    await run({ ok: true, waiting: true, text: 'Staff check.' }, message);
    assert.deepEqual(did, ['\u23f3', 'Staff check. (Maple Hollow)']);
    assert.equal(await run({ ok: true, added: true }, message), 'went on');
    assert.equal(signUpTracker.name, 'messageCreate');
});

test('the choice is on the page: on for new servers', () => {
    const f = FEATURE_SPECS['stream-signup'].fields.find((x) => x.key === 'check_owner');
    assert.deepEqual([f.type, f.default], ['toggle', 1]);
});

test('a blocked channel or member does not reach staff through the sign-up channel', async () => {
    checkOn();
    assert.match((await signUp(ANN, 'blocked_one')).text, /does not announce that channel/);
    db.tables.guild_streamer_blocklist[0].streamer_discord_id = BEA;
    invalidateStreamerBlocklist();
    assert.match((await signUp(BEA, 'bea_streams')).text, /does not announce that channel/);
    assert.equal(db.tables.stream_requests.length, 0);
});

test('before the migration a server saves its page as always, and sees the check as off; a new one starts with it on', async () => {
    const real = pool.execute, wrote = [];
    const lacking = (sql) => { if (/INSERT INTO `stream_signup_config`/.test(sql)) { if (/check_owner/.test(sql)) throw Object.assign(new Error("Unknown column 'check_owner' in 'INSERT INTO'"), { code: 'ER_BAD_FIELD_ERROR' }); wrote.push(sql); return true; } return false; };
    pool.execute = async (sql, p) => (lacking(sql) ? [{ affectedRows: 1 }] : real(sql, p));
    try {
        const shown = async () => { invalidateGuild(G); return getConfig('stream-signup', G); };
        const save = (c, more) => setConfig('stream-signup', G, { ...Object.fromEntries(FEATURE_SPECS['stream-signup'].fields.map((f) => [f.key, c[f.key] ?? null])), ...more });
        db.tables.stream_signup_config = [];
        assert.equal((await shown()).check_owner, 1);
        await save(await shown(), { level_gate: 5 });
        assert.equal(wrote.length, 1, 'the default is nothing chosen');
        db.tables.stream_signup_config = [{ guild_id: G, stream_signup_channel_id: PANEL, stream_announcement_channel_id: LIVE, level_gate: 3 }];
        const old = await shown();
        assert.equal(old.check_owner, 0, 'a page opened before the migration and saved after it must not switch it on');
        await save(old, { level_gate: 5 });
        assert.equal(wrote.length, 2);
        db.tables.stream_signup_config[0].check_owner = 1;
        assert.equal((await shown()).check_owner, 1, 'saved is saved');
    } finally { pool.execute = real; invalidateGuild(G); }
});
