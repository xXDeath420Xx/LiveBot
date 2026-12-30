import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { PermissionFlagsBits as P } from 'discord.js';
import pool from '../utils/db.js';
import { fakePost } from './fixtures/fake-post.js';

/*
 * A link removed as phishing told the member nothing, and staff could not say that it was wrong: wrong removals went
 * unnoticed for months. The member can now be told by DM (the Phishing links page; until somebody chooses, only where
 * another filter of the server sends one), and the alert has a button that sends a dispute.
 */
const G = '100000000000000651';
const ALERTS = '100000000000000652';
let config;                                   // phishing_config
let others;                                   // does the commission or link filter send a DM here
let columnMissing = false;                    // migration 650 has not run
const reports = [];                           // scam_reports rows written
const saved = [];                             // values written to dm_user
const realExecute = pool.execute;
const realQuery = pool.query;
async function answer(sql, args = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT domain FROM phishing_domains$/.test(q)) return [[{ domain: 'evil.example' }, { domain: 'bit.ly/2zo2ibr' }]];
    if (/FROM phishing_config WHERE guild_id = \?/.test(q)) return [[{ guild_id: G, enabled: 1, scan_images: 0, log_detections: 0, alert_channel_id: ALERTS, ...config }]];
    if (/FROM commission_spam_config .* UNION ALL .* FROM link_policy_config/.test(q)) return [others ? [{ 1: 1 }] : []];
    if (/^UPDATE phishing_config SET dm_user/.test(q)) {
        if (columnMissing) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' });
        saved.push(args[0]);
        return [{ affectedRows: 1 }];
    }
    if (/^INSERT INTO scam_reports/.test(q)) { reports.push(args); return [{ insertId: 77 }]; }
    if (/COUNT\(\*\) AS n/.test(q)) return [[{ n: 0 }]];
    if (/^SELECT/i.test(q)) return [[]];
    return [{ affectedRows: 1, insertId: 9 }];
}
pool.execute = answer;
pool.query = answer;

const { default: PhishingDetectionManager } = await import('../core/phishing-detection-manager.js');
const { invalidate } = await import('../core/message-threats.js');
const { removedText, tellsMember, disputedName } = await import('../core/phishing-notice.js');
const { handlePhishingWrong, handleDomainReportModal } = await import('../interactions/buttons/domain_report.js');
const { default: route } = await import('../dashboard/routes/api/features/phishing.js');
const manager = new PhishingDetectionManager(null);
await manager.loadDomains({ force: true });
const app = express();
app.use('/api/guilds/:guildId/phishing', express.json(), route);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(async () => { server.close(); pool.execute = realExecute; pool.query = realQuery; await pool.end().catch(() => {}); });
beforeEach(() => { config = { action: 'delete', dm_user: 1 }; others = false; columnMissing = false; reports.length = 0; saved.length = 0; invalidate(G); });

let n = 0;
/** A message in the server, with an alert channel next to it. */
function post(content, options = {}) {
    const message = fakePost(G, { content, userId: `2000000000000006${String(++n).padStart(2, '0')}`, ...options });
    const alerts = { ...message.channel, id: ALERTS, name: 'alerts', sent: [] };
    message.guild.channels.cache.set(ALERTS, alerts);
    return { message, alerts, dms: message.author.dms, member: message.member };
}

test('the member is told what was removed, without a link the bot should never send', async () => {
    const { message, dms } = post('free skins https://login.evil.example/claim');
    assert.equal(await manager.checkMessage(message), true);
    await new Promise(setImmediate);
    assert.equal(dms.length, 1);
    assert.match(dms[0].content, /\*\*Test server\*\*.*`evil\[\.\]example`.*list of known scam sites/);
    assert.match(dms[0].content, /tell a moderator there/);
    assert.doesNotMatch(dms[0].content, /evil\.example/);
    assert.deepEqual(dms[0].allowedMentions, { parse: [] });
});

test('a hacked account posting in every channel hears it once', async () => {
    const first = post('https://evil.example/a');
    await manager.checkMessage(first.message);
    const copy = post('https://evil.example/a', { userId: first.message.author.id });
    await manager.checkMessage(copy.message);
    await new Promise(setImmediate);
    assert.equal(copy.message.deleted, true);
    assert.equal(first.dms.length + copy.dms.length, 1);
});

test('nobody chose yet: only where another filter of the server sends a DM', async () => {
    for (const [chosen, elsewhere, expected] of [[null, false, 0], [null, true, 1], [undefined, true, 1], [0, true, 0], [1, false, 1]]) {
        config = { action: 'delete', dm_user: chosen }; others = elsewhere; invalidate(G);
        const { message, dms } = post('https://evil.example/x');
        await manager.checkMessage(message);
        await new Promise(setImmediate);
        assert.equal(dms.length, expected, `chosen ${chosen}, other filters ${elsewhere}`);
    }
    others = true;
    assert.equal(await tellsMember(G, null), true, 'a server without a row of its own');
});

test('a message that could not be removed is not called removed', async () => {
    const { message, dms } = post('https://evil.example/x');
    message.delete = async () => { throw new Error('Missing Permissions'); };
    await manager.checkMessage(message);
    await new Promise(setImmediate);
    assert.equal(dms.length, 0);
});

test('somebody who is kicked or banned for it is told before that: afterwards no DM reaches them', async () => {
    config = { action: 'ban', dm_user: 1 }; invalidate(G);
    const { message, dms, member } = post('https://evil.example/x');
    member.ban = async () => { member.removed = `ban after ${dms.length} DM`; };
    await manager.checkMessage(message);
    assert.equal(member.removed, 'ban after 1 DM');
});

test('a warning to the others counts as a report: the DM says so, and that alert has the button too', async () => {
    const { message, dms, alerts } = post("don't click this, it is a scam: https://evil.example/x");
    await manager.checkMessage(message);
    await new Promise(setImmediate);
    assert.match(dms[0].content, /reads like a report, so nothing else was done/);
    assert.doesNotMatch(dms[0].content, /password/);
    assert.equal(disputedName({ embeds: [alerts.sent[0].embeds[0].data] }), 'evil.example');
    assert.equal(alerts.sent[0].components[0].components[0].data.label, 'This was wrong');
});

test('a picture: the text names what was found, and wording has no block to dispute', async () => {
    assert.match(removedText({ server: 'S', domain: 'evil.example', picture: true }), /a picture in it showed a link to `evil\[\.\]example`/);
    assert.match(removedText({ server: 'S' }), /a picture in it looks like a known scam.*\n.*password.*\nIf the picture is harmless/s);
    const { message, alerts } = post('');
    await manager.takeAction(message, 'image-scam (casino+promo)', '(text inside image)', { ...config, alert_channel_id: ALERTS }, 'image-genre');
    assert.equal(alerts.sent.length, 1);
    assert.equal(alerts.sent[0].components, undefined);
});

/** A press of the button, or the sent box, by somebody with these permissions. */
function press(message, card, permissions, more = {}) {
    const user = { id: `3000000000000006${String(++n).padStart(2, '0')}`, username: 'mod', tag: 'mod', toString: () => '<@mod>' };
    const it = {
        customId: 'phish_wrong:1', guild: message.guild, guildId: G, user, member: { id: user.id, guild: message.guild, permissions: { has: (p) => permissions.includes(p) }, roles: { cache: new Map() } },
        message: { embeds: [card.embeds[0].data], edits: [], edit: async function (p) { this.edits.push(p); } },
        said: [], reply: async (p) => { it.said.push(p.content); }, modal: null, showModal: async (m) => { it.modal = m.data; }, ...more,
    };
    return it;
}

test('"This was wrong": staff only; it asks why, sends the dispute and marks the alert', async () => {
    const { message, alerts } = post('https://sub.evil.example/x');
    await manager.checkMessage(message);
    const card = alerts.sent[0];
    const button = card.components[0].components[0].data;
    assert.deepEqual([button.label, button.custom_id], ['This was wrong', 'phish_wrong:1']);

    const member = press(message, card, []);
    await handlePhishingWrong(member);
    assert.match(member.said[0], /need a moderation permission/);
    assert.equal(member.modal, null);

    const mod = press(message, card, [P.ModerateMembers]);
    await handlePhishingWrong(mod);
    assert.match(mod.modal.title, /Dispute the block on evil\.example/);
    const sent = press(message, card, [P.ModerateMembers], { user: mod.user, customId: mod.modal.custom_id, fields: { getTextInputValue: () => 'This is the site of our own shop.' } });
    await handleDomainReportModal(sent);
    assert.match(sent.said[0], /dispute #77 for \*\*evil\.example\*\*.*Never flag these domains/s);
    const [guildId, reporter, , type, where, name] = reports[0];
    assert.deepEqual([guildId, reporter, type, where, name], [G, mod.user.id, 'domain_dispute', 'alert', 'evil.example']);
    assert.match(reports[0].at(-1), /from a phishing alert/);
    const edit = sent.message.edits[0];
    assert.deepEqual(edit.components, []);
    assert.deepEqual(edit.embeds[0].data.fields.at(-1), { name: 'Disputed', value: '<@mod> says this was wrong (dispute #77).', inline: false });
});

test('the page of a shortener is disputed as that page', async () => {
    const { message, alerts } = post('https://bit.ly/2zO2iBr');
    await manager.checkMessage(message);
    const mod = press(message, alerts.sent[0], [P.BanMembers]);
    await handlePhishingWrong(mod);
    const sent = press(message, alerts.sent[0], [P.BanMembers], { user: mod.user, customId: mod.modal.custom_id, fields: { getTextInputValue: () => 'It leads to our own calendar.' } });
    await handleDomainReportModal(sent);
    assert.equal(reports[0][5], 'bit.ly/2zo2ibr');
});

test('an old card without a listed name has nothing to dispute', async () => {
    const { message } = post('x');
    const mod = press(message, { embeds: [{ data: { fields: [{ name: 'User', value: 'x' }] } }] }, [P.Administrator]);
    await handlePhishingWrong(mod);
    assert.deepEqual([mod.modal, mod.said[0]], [null, 'This card is no longer valid.']);
});

async function save(body) {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/guilds/${G}/phishing`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true, action: 'delete', log_detections: true, ...body }),
    });
    return (await r.json()).success;
}

test('saving the page: a choice is kept, and "as the other filters" stays that while nobody chose', async () => {
    config = { action: 'delete', dm_user: null };
    others = true;
    assert.equal(await save({ dm_user: true }), true);
    assert.deepEqual(saved, [], 'the box showed what the other filters do');
    assert.equal(await save({ dm_user: false }), true);
    assert.deepEqual(saved, [0]);
    config.dm_user = 0;
    await save({ dm_user: false });
    await save({ dm_user: true });
    assert.deepEqual(saved, [0, 0, 1]);
    saved.length = 0;
    await save({});
    assert.deepEqual(saved, [], 'a request without it changes nothing');
    columnMissing = true;
    assert.equal(await save({ dm_user: true }), true, 'before the migration the rest of the page still saves');
});
