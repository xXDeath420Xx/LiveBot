import './fixtures/test-log-dir.js';
/*
 * Things two commands can do (core/command-pairs.js): both work, and the other way names the main one in a small line under its answer.
 */
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Collection, EmbedBuilder, MessageFlags } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { default: pool } = await import('../utils/db.js');
const { OTHER_WAYS, mainWay, withLine, leadToMain } = await import('../core/command-pairs.js');
const { _internals, describePath } = await import('../core/universal-commands.js');
const { handleTimezoneConversion } = await import('../commands/tools/tools-convert-handler.js');
const { AFFIRMATIONS } = await import('../core/affirmations.js');
const { buildManageNav } = await import('../core/manage-nav.js');
const { FEATURE_SPECS } = await import('../core/feature-config-spec.js');
after(() => pool.end().catch(() => {}));

const G = '100000000000000001';
const commands = new Collection();
for (const f of ['community/manage.js', 'admin/cc.js', 'admin/alerts.js', 'discord/native-poll.js', 'info/lookup.js', 'info/user.js', 'info/stats.js', 'info/server.js', 'tools/tools.js', 'tools/timezone.js', 'info/info.js', 'tools/selfcare.js', 'admin/todo.js']) {
    const { default: c } = await import(pathToFileURL(path.join(root, 'commands', f)).href);
    commands.set(c.data.name, c);
}
_internals.buildIndex({ commands });

test('every pair is made of commands and pages that exist', () => {
    const pages = new Set(buildManageNav(FEATURE_SPECS).flatMap((s) => (s.items ?? s.pages ?? []).map((i) => i.page ?? i.key)));
    const exists = (p) => { const [name, ...rest] = p.split(' '); let at = commands.get(name)?.data.toJSON(); for (const w of rest) at = at?.options?.find((o) => o.name === w); return !!at; };
    for (const [other, { main, page }] of Object.entries(OTHER_WAYS)) {
        assert.ok(exists(other), other);
        if (main) assert.ok(exists(main) && (describePath(main).slash || describePath(main).text), main);
        if (page && pages.size) assert.ok(pages.has(page[0]), page[0]);
    }
});

test('the line names the main command the way it is used, and the page for staff', () => {
    assert.equal(mainWay('native-poll', G), `-# The main command for this is \`/manage poll create\`. On the dashboard: [Polls](<https://certifriedmultitool.com/manage/${G}?page=polls>).`);
    assert.equal(mainWay('alerts scheduled create', G), `-# On the dashboard: [Scheduled messages](<https://certifriedmultitool.com/manage/${G}?page=scheduled-messages>).`);
    assert.match(mainWay('knowledge inspire affirmation'), /`\/[a-z ]*affirmation`, typed as a message\.$/);
    for (const p of ['cc run', 'cc list', 'todo add', 'manage poll create', 'alerts autopublish status', 'knowledge inspire quote', '', null]) assert.equal(mainWay(p, G), null, `${p}`);
});

test('it goes under the answer, and never breaks one', () => {
    assert.deepEqual(withLine('Done.', '-# x'), { content: 'Done.\n-# x' });
    const embeds = [new EmbedBuilder().setTitle('t')];
    assert.deepEqual(withLine({ embeds }, '-# x'), { embeds, content: '-# x' });
    const long = { content: 'x'.repeat(1999) }, parts = { flags: MessageFlags.IsComponentsV2, components: [] };
    assert.equal(withLine(long, '-# x'), long);
    assert.equal(withLine(parts, '-# x'), parts);
    assert.equal(withLine(undefined, '-# x'), undefined);
});

test('a command that is the other way answers with it, any other as before', async () => {
    const run = async (commandName, group, sub) => {
        const sent = [];
        const i = { commandName, guildId: G, options: { getSubcommandGroup: () => group, getSubcommand: () => sub }, reply: async (o) => sent.push(o), editReply: async (o) => sent.push(o), followUp: async (o) => sent.push(o) };
        leadToMain(i);
        await i.reply('a'); await i.editReply({ content: 'b' }); await i.followUp('c');
        return sent.map((o) => (typeof o === 'string' ? o : o.content));
    };
    const [a, b, c] = await run('cc', null, 'add');
    assert.match(a, /^a\n-# The main command for this is `\/manage commands create`/);
    assert.match(b, /^b\n-# /);
    assert.equal(c, 'c', 'said once');
    assert.deepEqual(await run('cc', null, 'run'), ['a', 'b', 'c']);
    for (const f of ['events/interactionCreate.js', 'core/universal-commands.js']) assert.match(fs.readFileSync(path.join(root, f), 'utf8'), /leadToMain\((?:interaction|ctx)\);\r?\n\s+themeReplies/, f);
});

test('/tools convert timezone reckons with summer time and knows the short names', async (t) => {
    t.after(() => mock.timers.reset());
    const convert = async (time, from, to) => {
        let sent;
        await handleTimezoneConversion({ guildId: G, options: { getString: (n) => ({ time, from, to })[n] }, reply: async (o) => { sent = o; } });
        return sent.embeds ? sent.embeds[0].data.fields.map((f) => f.value) : sent.content;
    };
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-07-10T12:00:00Z') });
    assert.deepEqual(await convert('14:30', 'America/New_York', 'Europe/Berlin'), ['14:30', '20:30', '6 hours ahead']);
    assert.deepEqual(await convert('9:05', 'EST', 'jst'), ['09:05', '22:05', '13 hours ahead'], 'summer time in New York');
    assert.deepEqual(await convert('23:00', 'Europe/London', 'Asia/Kolkata'), ['23:00', '03:30 (the next day)', '4.5 hours ahead']);
    assert.deepEqual(await convert('01:00', 'Europe/Paris', 'America/Honolulu'), ['01:00', '13:00 (the day before)', '12 hours behind']);
    assert.deepEqual(await convert('08:00', 'UTC', 'GMT'), ['08:00', '08:00', 'None']);
    mock.timers.reset();
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-10T12:00:00Z') });
    assert.deepEqual(await convert('9:05', 'EST', 'jst'), ['09:05', '23:05', '14 hours ahead']);
    assert.match(await convert('25:00', 'UTC', 'CET'), /HH:MM/);
    assert.match(await convert('12:00', 'UTC', 'Mars'), /No time zone is called "Mars"/);
});

test('both affirmation commands draw from one list', async () => {
    const said = async (file, call) => { const { default: c, ...named } = await import(pathToFileURL(path.join(root, file)).href); let e; await call(c ?? named, { guildId: G, reply: async (o) => { e = o.embeds[0].data.description.replace(/\*/g, ''); } }); return e; };
    assert.ok(AFFIRMATIONS.general.includes(await said('commands/info/info.js', (c, i) => c.inspireAffirmation(i))));
    assert.ok(AFFIRMATIONS.success.includes(await said('commands/tools/selfcare/wellness.js', (m, i) => m.execute({ ...i, options: { getSubcommand: () => 'affirmation', getString: () => 'success' } }))));
});
