import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

/*
 * The welcome DM can wait until a new member accepts the rules screening (welcome_settings.dm_welcome_when
 * = 'rules'), so a server can use it to point people to its roles channel once they are actually in.
 */
const { handleGuildMemberAdd, handleRulesAccepted, welcomeDmWhen } = await import('../core/greeting-manager.js');
const { default: pool } = await import('../utils/db.js');

const GUILD = '100000000000000549';
let nextId = 200000000000000549n;

function fakeMember({ pending = false } = {}) {
    const id = String(nextId++);
    const sent = [];
    const guild = { id: GUILD, name: 'Maple Hollow', memberCount: 42, channels: { cache: new Map() } };
    return {
        id, pending, sent, displayName: 'Bramble', nickname: null, joinedAt: new Date(), joinedTimestamp: Date.now(),
        user: { id, username: 'bramble', globalName: 'Bramble', tag: 'bramble', bot: false, displayAvatarURL: () => 'http://127.0.0.1:9/a.png' },
        client: { isDefaultBot: true },
        guild,
        roles: { cache: new Map() },
        send: async (msg) => { sent.push(msg.content); },
        toString() { return `<@${id}>`; },
    };
}

async function settings(when, enabled = 1) {
    await pool.execute(
        `INSERT INTO welcome_settings (guild_id, dm_welcome_enabled, dm_welcome_message, dm_welcome_when) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE dm_welcome_enabled = VALUES(dm_welcome_enabled), dm_welcome_message = VALUES(dm_welcome_message), dm_welcome_when = VALUES(dm_welcome_when)`,
        [GUILD, enabled, 'Thanks for accepting the rules in {server}! Pick your roles in <#300000000000000549>.', when]);
}

test.after(() => pool.execute('DELETE FROM welcome_settings WHERE guild_id = ?', [GUILD]));

test('welcomeDmWhen is join unless the server chose rules', () => {
    assert.equal(welcomeDmWhen({}), 'join');
    assert.equal(welcomeDmWhen({ dm_welcome_when: 'join' }), 'join');
    assert.equal(welcomeDmWhen({ dm_welcome_when: 'rules' }), 'rules');
    assert.equal(welcomeDmWhen({ dm_welcome_when: 'something else' }), 'join');
});

test('set to go after the rules, nothing is sent while the member is on the rules screen', async () => {
    await settings('rules');
    const m = fakeMember({ pending: true });
    await handleGuildMemberAdd(m);
    assert.deepEqual(m.sent, []);
});

test('accepting the rules sends it once, with the channel link intact', async () => {
    await settings('rules');
    const m = fakeMember({ pending: false });
    assert.equal(await handleRulesAccepted(m), true);
    assert.equal(await handleRulesAccepted(m), false, 'a repeated update does not send it again');
    assert.equal(m.sent.length, 1);
    assert.match(m.sent[0], /Maple Hollow/);
    assert.match(m.sent[0], /<#300000000000000549>/);
});

test('a server without the rules screen still gets it on join', async () => {
    await settings('rules');
    const m = fakeMember({ pending: false });
    await handleGuildMemberAdd(m);
    assert.equal(m.sent.length, 1);
});

test('set to go on join, it goes on join and accepting the rules sends nothing more', async () => {
    await settings('join');
    const m = fakeMember({ pending: true });
    await handleGuildMemberAdd(m);
    assert.equal(m.sent.length, 1);
    assert.equal(await handleRulesAccepted(m), false);
    assert.equal(m.sent.length, 1);
});

test('switched off, accepting the rules sends nothing', async () => {
    await settings('rules', 0);
    const m = fakeMember();
    assert.equal(await handleRulesAccepted(m), false);
    assert.deepEqual(m.sent, []);
});

test('the rules-accepted handler is wired in, and the dashboard saves and shows the choice', () => {
    const update = fs.readFileSync(new URL('../events/guildMemberUpdate.js', import.meta.url), 'utf8');
    assert.match(update, /assignAutoroles\(newMember, \{ source: 'screening' \}\);\s*\n(?:.*\n)*?\s*await handleRulesAccepted\(newMember\);/);
    const server = fs.readFileSync(new URL('../dashboard/server.js', import.meta.url), 'utf8');
    assert.match(server, /\['dm_welcome_when', req\.body\.dm_welcome_when === 'rules' \? 'rules' : 'join'\]/);
    const view = fs.readFileSync(new URL('../dashboard/views/partials/manage/welcome.ejs', import.meta.url), 'utf8');
    assert.match(view, /name="dm_welcome_when"/);
    assert.match(view, /After they accept the rules/);
});
