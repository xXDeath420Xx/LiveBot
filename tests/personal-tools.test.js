import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import my from '../commands/tools/my.js';
import translateMenu, { translateMessage } from '../commands/context/translate-message.js';
import userInfo from '../commands/context/user-info.js';
import timezone from '../commands/tools/timezone.js';
import ReminderManager from '../core/reminder-manager.js';
import { forGlobalList, isPersonalCommand, isPersonalUse } from '../core/personal-install.js';
import { fitCustomBotCommands } from '../core/custom-bot-commands.js';
import { buildIndex, describePath } from '../core/universal-commands.js';
import { flush } from '../core/command-usage.js';
import { database } from './fixtures/personal-db.js';
import { loadThemes, themeReplies } from '../core/guild-theme.js';
import pool from '../utils/db.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // the gate loads every button handler, some of which want a key
const { default: interactionCreate } = await import('../events/interactionCreate.js');

/*
 * MKT-26: Translate, time zones, weather and reminders for people who added CertiFried to their own Discord account: in any
 * server and in private chats, only for them, with nothing of a server in it and nothing kept about where they used it.
 */

const ANA = '400000000000000001', FOREIGN = '100000000000000007', HOME = '100000000000000001';
const OWN = { userId: ANA, guildId: null };

/** One use of /my. Collects what is said, and whether only the person can see it. */
function use(sub, options = {}, o = {}) {
    const said = [], dms = [];
    const seen = (p) => said.push({ text: p.content ?? '', embeds: (p.embeds ?? []).map(e => e.data ?? e), hidden: p.flags === MessageFlags.Ephemeral || p.ephemeral === true });
    let hidden = false;
    const user = { id: ANA, username: 'ana', tag: 'ana', send: async (m) => { if (o.dmError) throw Object.assign(new Error('no'), { code: o.dmError }); dms.push(m.content); } };
    return Object.assign({
        said, dms, commandName: 'my', user, locale: 'de', context: 0, guildId: FOREIGN, channelId: '300000000000000009', guild: null, channel: null, member: {},
        authorizingIntegrationOwners: OWN, applicationId: '100900000000000001', type: 2, replied: false, deferred: false,
        client: { isDefaultBot: true, managersReady: true, isReady: () => true, commands: new Map([['my', my]]), cooldowns: new Map(), weatherManager: o.weather },
        options: {
            getSubcommand: () => sub, getSubcommandGroup: () => null, data: [], getString: (n) => options[n] ?? null, getBoolean: (n) => options[n] ?? null,
            getFocused: () => ({ name: o.focused, value: options[o.focused] ?? '' }),
        },
        reply: async (p) => { seen(p); }, deferReply: async (p) => { hidden = p.flags === MessageFlags.Ephemeral || p.ephemeral === true; },
        editReply: async (p) => { seen({ ...p, ephemeral: hidden }); }, followUp: async (p) => { seen(p); }, respond: async (c) => { said.push(...c); },
        isChatInputCommand: () => true, isRepliable: () => true, isUserContextMenuCommand: () => false, isMessageContextMenuCommand: () => false, isAutocomplete: () => false, isButton: () => false,
    }, o.interaction);
}
const TRANSLATE = { translate: async (text, { to }) => ({ text: `${text} (${to})`, from: 'en', to }), getUserPrefs: async () => ({}), getStoredLocale: async () => null, logWarn: async () => {} };
const unix = (d) => Math.floor(new Date(d).getTime() / 1000);

test('/my is only for people\'s own accounts: servers and custom bots have the same commands as before', () => {
    const all = [my, translateMenu, userInfo, timezone].map(c => c.data.toJSON());
    assert.deepEqual(all.filter(isPersonalCommand).map(c => c.name), ['my']);
    assert.deepEqual(forGlobalList(all).map(c => [c.name, c.integration_types]), [['my', [1]], ['Translate', [0, 1]], ['User Info', [0, 1]], ['timezone', [0]]],
        'and a server command is not offered to people outside servers');
    assert.deepEqual(fitCustomBotCommands(all).commands.map(c => c.name), ['Translate', 'User Info', 'timezone']);
    for (const c of all.slice(0, 3)) assert.deepEqual(c.contexts, [0, 1, 2], `${c.name}: servers, the bot's messages and private chats`);
    buildIndex({ commands: new Map([['my', my], ['timezone', timezone]]) });
    assert.equal(describePath('my remind').text, null, 'typed in a chat everybody would see the answer');
});

test('in a server the server\'s own CertiFried goes first', () => {
    assert.equal(isPersonalUse({ authorizingIntegrationOwners: OWN }), true);
    assert.equal(isPersonalUse({ authorizingIntegrationOwners: { userId: ANA, guildId: HOME } }), false);
    assert.equal(isPersonalUse({}), false);
});

test('it runs in a server with a bot of its own, and nothing about the place is kept', async (t) => {
    const db = database(); t.after(db.close);
    const log = t.mock.method(console, 'log', () => {});
    // The bot is in that server too: its log, its counts and its rules must not see it either.
    const counted = [];
    const guild = { id: FOREIGN, name: 'Maple Hollow', get channels() { throw new Error('looked into the server'); } };
    const i = use('zone', { zone: 'Berlin' }, { interaction: { guild } });
    i.client.serverStatsManager = { trackCommand: (id) => counted.push(id) };
    await interactionCreate.execute(i);
    assert.match(i.said[0].text, /Your time zone is \*\*Europe\/Berlin\*\*/);
    assert.deepEqual(counted, []);
    assert.deepEqual(db.reads.filter(s => /guild|command_restrictions|logging/.test(s)), [], 'no server is looked up');
    await flush();
    const [[guildId, channelId, userId, , command, path]] = db.usage;
    assert.deepEqual([guildId, channelId, userId, command, path], ['', null, ANA, 'my', 'my zone']);
    assert.ok(log.mock.calls.every(c => !String(c.arguments[0]).includes(FOREIGN)), 'also not in the log');
});

test('the footer a server puts on its commands is not on somebody\'s own tools', async (t) => {
    t.mock.method(pool, 'execute', async () => [[{ guild_id: FOREIGN, enabled: 1, footer_text: 'Maple Hollow' }]]);
    await loadThemes();
    const command = (owners) => ({ guildId: FOREIGN, authorizingIntegrationOwners: owners, reply: async () => {} });
    assert.deepEqual([themeReplies(command({ guildId: FOREIGN, userId: null })), themeReplies(command(OWN))], [true, false]);
});

test('every answer is only for the person, whatever is asked', async (t) => {
    const db = database(); t.after(db.close);
    const weather = { getUserLocation: async () => null, getCurrentWeather: async () => { throw new Error('down'); } };
    for (const [sub, options] of [['translate', { text: 'hello', to: 'French' }], ['translate', { text: 'hello', to: 'Klingon' }], ['language', { language: 'French' }], ['time', {}], ['time', { zone: 'Tokyo' }],
        ['time', { zone: 'Atlantis' }], ['convert', { time: '8pm', from: 'Tokyo' }], ['zone', { zone: 'Berlin' }], ['convert', { time: '8pm', from: 'Tokyo' }], ['weather', {}], ['weather', { place: 'Berlin' }],
        ['remind', { when: 'banana', about: 'x' }], ['remind', { when: '2h', about: 'tea' }], ['reminders', {}], ['reminders', { delete: '99' }], ['data', {}]]) {
        const i = use(sub, options, { weather });
        await my.execute(i, TRANSLATE);
        assert.ok(i.said.length, `${sub} answers`);
        for (const s of i.said) { assert.equal(s.hidden, true, `${sub}: ${s.text}`); assert.doesNotMatch(s.text, /undefined|null|NaN/); }
    }
});

test('translate: into the asked language, else the person\'s own; a long one goes on in more messages', async () => {
    const fr = use('translate', { text: 'hello', to: 'french' });
    await my.execute(fr, TRANSLATE);
    assert.match(fr.said[0].text, /hello \(fr\)$/);
    const de = use('translate', { text: 'hello' });
    await my.execute(de, TRANSLATE);
    assert.match(de.said[0].text, /hello \(de\)$/, 'the language of their Discord');
    const long = use('translate', { text: 'x'.repeat(5000), to: 'fr' });
    await my.execute(long, TRANSLATE);
    assert.equal(long.said.map(s => s.text.replace(/^\*\*Translated.*\n/, '')).join(''), `${'x'.repeat(5000)} (fr)`);
});

test('right-click Translate outside servers: every language, no server\'s settings, and authors who opted out stay out', async () => {
    const message = { id: 'm1', content: 'hallo', author: { id: '400000000000000002' } };
    const deps = { ...TRANSLATE, isVoiceOptedOut: async () => false, getTranslationConfig: async () => { throw new Error('read a server\'s settings'); } };
    const r = await translateMessage({ message, userId: ANA, guildId: null, locale: 'fi' }, deps);
    assert.match(r.content, /hallo \(fi\)$/, 'Finnish is offered though no server chose it');
    const same = await translateMessage({ message, userId: ANA, guildId: null, locale: 'en-US' }, deps);
    assert.match(same.content, /already in English.*`\/my translate`/);
    assert.equal(same.components, undefined, 'buttons would have to read the message again');
    const out = await translateMessage({ message, userId: ANA, guildId: null }, { ...deps, getUserPrefs: async () => ({ opted_out: true }) });
    assert.match(out.content, /asked not to be translated/);
});

test('time: a zone by its city, the time somewhere else, and one turned into the other', async (t) => {
    const db = database(); t.after(db.close);
    const say = async (sub, options) => { const i = use(sub, options); await my.execute(i); return i.said[0].text; };
    assert.match(await say('time', {}), /do not know your time zone/);
    assert.match(await say('zone', { zone: 'berlin', clock: '24' }), /Europe\/Berlin/);
    assert.match(await say('time', { zone: 'tokyo' }), /in Asia\/Tokyo\. For you it is .*CES?T/);
    const text = await say('convert', { time: '2027-01-05 20:00', from: 'New York' });
    assert.match(text, /Jan 5 · 20:00 EST in America\/New_York is \*\*Wed, Jan 6 · 02:00 CET\*\* in Europe\/Berlin/);
    assert.match(await say('convert', { time: '8pm' }), /Choose another place/);
});

test('weather: the place asked for, else the one already saved for alerts', async (t) => {
    const db = database(); t.after(db.close);
    const asked = [];
    const now = { locationName: 'Denver, Colorado, US', condition: 'Sunny', tempF: '50', tempC: '10', feelsLikeF: '50', feelsLikeC: '10', windSpeed: '5', humidity: '30', observationTime: 1, iconUrl: null };
    const weather = { getUserLocation: async () => ({ city_name: 'Denver', state: 'CO' }), getCurrentWeather: async (p) => { asked.push(p); return now; } };
    for (const options of [{ place: 'Oslo' }, {}]) { const i = use('weather', options, { weather }); await my.execute(i); assert.match(i.said[0].embeds[0].title, /Denver, Colorado/); }
    assert.deepEqual(asked, ['Oslo', 'Denver, CO']);
});

test('a reminder comes as a private message; the first one checks that it can', async (t) => {
    const db = database(); t.after(db.close);
    const closed = use('remind', { when: '2h', about: 'Take the pizza out' }, { dmError: 50278 });
    await my.execute(closed);
    assert.match(closed.said[0].text, /cannot send you a direct message.*Nothing was saved/);
    assert.equal(db.reminders.length, 0);

    const first = use('remind', { when: '2h', about: 'Take the pizza out' });
    await my.execute(first);
    assert.match(first.dms[0], /reminders arrive here/);
    assert.match(first.said[0].text, new RegExp(`<t:${unix(db.reminders[0].remind_at)}:F>`));
    const second = use('remind', { when: '3h', about: 'Call Bo' });
    await my.execute(second);
    assert.deepEqual(second.dms, [], 'only the first one');
    const inMessages = use('remind', { when: '1h', about: 'x' }, { interaction: { context: 1, user: { id: '400000000000000009', send: async () => { throw new Error('not needed'); } } } });
    await my.execute(inMessages);
    assert.match(inMessages.said[0].text, /I will remind you/, 'they are writing to the bot already');

    const asksZone = use('remind', { when: 'tomorrow 8pm', about: 'x' });
    await my.execute(asksZone);
    assert.match(asksZone.said[0].text, /`\/my zone`/);
});

test('reminders are sent once, a daily one again at the same time, and a deleted one never', async (t) => {
    const db = database(); t.after(db.close);
    db.zones.set(ANA, { time_zone: 'Europe/Berlin', time_format: '24', private_mode: 0 });
    for (const o of [{ when: '1h', about: 'Tea' }, { when: '2h', about: 'Water the plants', repeat: 'day' }, { when: '3h', about: 'Gone' }]) await my.execute(use('remind', o));
    const list = use('reminders');
    await my.execute(list);
    assert.match(list.said[0].text, /Tea[\s\S]*every day: Water the plants[\s\S]*Gone/);
    const pick = use('reminders', { delete: 'gone' }, { focused: 'delete' });
    await my.autocomplete(pick);
    assert.equal(pick.said.length, 1);
    const del = use('reminders', { delete: pick.said[0].value });
    await my.execute(del);
    assert.equal(del.said[0].text, 'That reminder is deleted.');

    const sent = [];
    const manager = new ReminderManager({ isDefaultBot: true, users: { fetch: async (id) => ({ id, send: async (m) => { sent.push(m.content); } }) } });
    const due = db.reminders[1].remind_at;
    t.mock.timers.enable({ apis: ['Date'], now: due.getTime() + 1000 });
    db.now = new Date();
    await manager.checkReminders();
    assert.deepEqual(sent, ['**Reminder:** Tea', '**Reminder:** Water the plants\n-# This comes every day. Stop it with /my reminders.']);
    assert.equal(db.reminders.length, 1);
    assert.equal(db.reminders[0].remind_at - due, 86_400_000);
    await manager.checkReminders();
    assert.equal(sent.length, 2);
});

test('User Info answers again, also where the bot does not know the member', async () => {
    const said = [];
    const user = { id: '400000000000000002', tag: 'bo', bot: false, createdTimestamp: 1_700_000_000_000, displayAvatarURL: () => 'https://cdn.example/a.png', toString: () => '<@400000000000000002>' };
    const base = { targetUser: user, deferReply: async () => {}, editReply: async (p) => { said.push(p.embeds[0].data); } };
    await userInfo.execute({ ...base, guild: null, targetMember: { joined_at: '2026-01-02T00:00:00.000Z', roles: ['500000000000000001'], premium_since: null } });
    const fields = Object.fromEntries(said[0].fields.map(f => [f.name, f.value]));
    assert.match(fields['Joined server'], new RegExp(`<t:${unix('2026-01-02')}:D>`));
    assert.equal(fields['Roles (1)'], '<@&500000000000000001>');
    assert.equal(fields['Boosting since'], undefined);
    await userInfo.execute({ ...base, guild: null, targetMember: null });
    assert.equal(said.length, 2, 'in a private chat');
});
