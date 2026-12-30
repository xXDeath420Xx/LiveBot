import test from 'node:test';
import assert from 'node:assert/strict';
import moment from 'moment-timezone';

/*
 * Time zone roles preset (core/timezone-roles.js, migration 508). DB-free: the store, the panel
 * message I/O, the guild and the timezone manager are in-memory fakes.
 */
const tzr = await import('../core/timezone-roles.js');
const rr = await import('../core/reaction-role-manager.js');
const {
    DEFAULT_ZONES, ZONE_CATALOGUE, MAX_PRESET_ZONES, describeZone, formatOffset, zonesEquivalent, matchPresetZone,
    normaliseZoneList, applyTimezonePreset, syncZoneFromPanelPick, syncRoleFromZone,
    CLEAR_LABEL, PANEL_PLACEHOLDER, ROLE_COLOR,
} = tzr;
const { planSelectToggle, buildPanelMessage, CLEAR_VALUE, panelCapacity } = rr;

const WINTER = new Date('2026-01-15T12:00:00Z'); // a Thursday
const SUMMER = new Date('2026-07-15T12:00:00Z'); // a Wednesday

// ── Zone list ────────────────────────────────────────────────────────────────

test('the default list fits a dropdown with the remove option, and every zone is a real IANA zone', () => {
    assert.ok(DEFAULT_ZONES.length <= 25);
    assert.ok(DEFAULT_ZONES.length <= MAX_PRESET_ZONES);
    assert.equal(MAX_PRESET_ZONES + 1, 25, '24 zones + "Remove my time zone role" = Discord\'s 25 options');
    for (const z of ZONE_CATALOGUE) {
        assert.ok(moment.tz.zone(z.zone), `${z.zone} is IANA`);
        assert.ok(!/^Etc\/|GMT[+-]|UTC[+-]/.test(z.zone), `${z.zone} is not a fixed offset`);
        assert.ok(z.label.length <= 80);
    }
    assert.equal(new Set(ZONE_CATALOGUE.map(z => z.zone)).size, ZONE_CATALOGUE.length);
    assert.equal(new Set(ZONE_CATALOGUE.map(z => z.label.toLowerCase())).size, ZONE_CATALOGUE.length);
    for (const want of ['Pacific Time (US/Canada)', 'Eastern Time (US/Canada)', 'UK / Ireland', 'Central Europe', 'India', 'Australia East']) {
        assert.ok(DEFAULT_ZONES.some(z => z.label === want), want);
    }
});

test('the default list covers every continent group and the zones this guild\'s members saved', () => {
    const areas = new Set(DEFAULT_ZONES.map(z => z.zone.split('/')[0]));
    for (const a of ['America', 'Europe', 'Africa', 'Asia', 'Australia', 'Pacific']) assert.ok(areas.has(a), a);
    assert.ok(DEFAULT_ZONES.some(z => z.zone === 'Asia/Dubai'), 'Middle East');
    // 2026-11-23 aggregate for guild 1000000000000200010: 1 member on America/Los_Angeles; server zone America/Chicago.
    for (const saved of ['America/Los_Angeles', 'America/Chicago']) assert.ok(matchPresetZone(saved, DEFAULT_ZONES), saved);
});

test('a list longer than 24 is refused, as are unknown zones and duplicates', () => {
    const tooMany = ZONE_CATALOGUE.slice(0, 25).map(z => z.key);
    assert.match(normaliseZoneList(tooMany).errors.join(' '), /24 zones/);
    assert.equal(normaliseZoneList(DEFAULT_ZONES.map(z => z.key)).errors.length, 0);
    assert.match(normaliseZoneList([{ label: 'Mars', zone: 'Mars/Olympus' }]).errors[0], /not an IANA/);
    assert.match(normaliseZoneList(['india', { label: 'India again', zone: 'Asia/Kolkata' }]).errors[0], /twice/);
    assert.deepEqual(normaliseZoneList([{ label: '  Portugal ', zone: 'Europe/Lisbon' }]).zones, [{ label: 'Portugal', zone: 'Europe/Lisbon' }]);
});

// ── Offsets across DST ───────────────────────────────────────────────────────

test('offset labels follow daylight saving (fixed dates)', () => {
    assert.equal(describeZone('America/Los_Angeles', WINTER), 'UTC-08:00 · 4:00 AM Thu');
    assert.equal(describeZone('America/Los_Angeles', SUMMER), 'UTC-07:00 · 5:00 AM Wed');
    assert.equal(describeZone('Europe/London', WINTER), 'UTC+00:00 · 12:00 PM Thu');
    assert.equal(describeZone('Europe/London', SUMMER), 'UTC+01:00 · 1:00 PM Wed');
    assert.equal(describeZone('Australia/Sydney', WINTER), 'UTC+11:00 · 11:00 PM Thu'); // southern summer
    assert.equal(describeZone('Australia/Sydney', SUMMER), 'UTC+10:00 · 10:00 PM Wed');
    assert.equal(describeZone('Asia/Kolkata', WINTER), 'UTC+05:30 · 5:30 PM Thu');
    assert.equal(describeZone('America/Phoenix', SUMMER), 'UTC-07:00 · 5:00 AM Wed'); // no DST
    assert.equal(formatOffset(-210), 'UTC-03:30');
    for (const z of DEFAULT_ZONES) assert.ok(describeZone(z.zone, SUMMER).length <= 100);
});

test('zones with the same rules match; a saved zone finds its preset option', () => {
    assert.ok(zonesEquivalent('Europe/Paris', 'Europe/Berlin', WINTER));
    assert.ok(!zonesEquivalent('America/Phoenix', 'America/Denver', WINTER), 'Arizona has no DST');
    assert.ok(!zonesEquivalent('Africa/Lagos', 'Europe/Berlin', WINTER), 'same in winter, not in summer');
    assert.equal(matchPresetZone('America/Toronto', DEFAULT_ZONES, WINTER).label, 'Eastern Time (US/Canada)');
    assert.equal(matchPresetZone('Asia/Calcutta', DEFAULT_ZONES, WINTER).label, 'India');
    assert.equal(matchPresetZone('Asia/Tehran', DEFAULT_ZONES, WINTER), null);
});

// ── Fakes ────────────────────────────────────────────────────────────────────

let nextId = 900000000000000000n;
const snowflake = () => String(nextId++);

function fakeGuild({ existing = [] } = {}) {
    const guildId = '100000000000000777';
    const cache = new Map();
    const add = (r) => { cache.set(r.id, r); return r; };
    add({ id: guildId, name: '@everyone', position: 0 });
    add({ id: '200000000000000001', name: 'Member', position: 1 });
    for (const [i, name] of existing.entries()) add({ id: snowflake(), name, position: 2 + i });
    const bot = add({ id: '200000000000000099', name: 'CertiFried', position: 2 + existing.length });
    add({ id: '200000000000000100', name: 'Owner', position: 3 + existing.length });
    const created = [];
    const positionCalls = [];
    const guild = {
        id: guildId,
        roles: {
            cache,
            async create(opts) {
                const role = add({ id: snowflake(), name: opts.name, position: 1, opts });
                created.push(role);
                return role;
            },
            async fetch() { return cache; },
            // Discord: a bot may not use its own highest position or above, nor renumber past it; after a
            // move the whole list is renumbered 1..n in display order (ties: older role higher).
            async setPositions(list) {
                positionCalls.push(list);
                for (const { position } of list) if (position >= bot.position) throw new Error('Missing Permissions');
                for (const { role, position } of list) cache.get(role).position = position;
                const rest = order().filter(r => r.id !== guildId).reverse();
                rest.forEach((r, i) => { r.position = i + 1; });
            },
        },
        members: { me: { roles: { highest: bot, cache: new Map([[bot.id, bot]]) } }, async fetchMe() { return this.me; } },
    };
    const order = () => tzr.displayOrder([...cache.values()]);
    return { guild, created, positionCalls, bot, order };
}

function fakeStore() {
    const db = { presets: new Map(), zones: new Map(), panels: new Map(), mappings: new Map(), nextPanel: 1 };
    return {
        db,
        async getPreset(g) { return db.presets.get(g) || null; },
        async getPresetByPanel(id) { return [...db.presets.values()].find(p => p.panel_id === id) || null; },
        async listPresets() { return [...db.presets.values()]; },
        async getZones(g) { return db.zones.get(g) || []; },
        async savePreset(g, panelId, zones) {
            db.presets.set(g, { guild_id: g, panel_id: panelId });
            db.zones.set(g, zones.map((z, i) => ({ ...z, position: i })));
        },
        async touchRefresh() {},
        async getPanel(id) { return db.panels.get(id) || null; },
        async createPanel({ guildId, channelId }) {
            const id = db.nextPanel++;
            db.panels.set(id, {
                id, guild_id: guildId, channel_id: channelId, message_id: null, panel_name: 'Time zone',
                panel_mode: 'unique', interaction_type: 'select_menu', max_selections: 1,
                placeholder_text: PANEL_PLACEHOLDER, clear_option_label: CLEAR_LABEL,
            });
            return id;
        },
        async enforcePanelShape() {},
        async getMappings(id) { return db.mappings.get(id) || []; },
        async syncMappings(id, rows) { db.mappings.set(id, rows.map(r => ({ ...r }))); },
        async updateDescriptions(id, rows) {
            for (const r of rows) {
                const m = (db.mappings.get(id) || []).find(x => x.role_id === r.role_id);
                if (m) m.description = r.description;
            }
        },
    };
}

function fakeIo(store) {
    const io = { posts: 0, refreshes: 0 };
    io.post = async ({ panel }) => {
        io.posts++;
        const id = snowflake();
        store.db.panels.get(panel.id).message_id = id;
        return { ok: true, message: { id } };
    };
    io.refresh = async () => { io.refreshes++; return 'updated'; };
    return io;
}

// ── Roles and the panel ──────────────────────────────────────────────────────

test('roles that exist by name are reused; new ones are neutral, unhoisted, unmentionable, no permissions, just under the bot', async () => {
    const { guild, created, bot, order } = fakeGuild({ existing: ['india', 'Pacific Time (US/Canada)'] });
    const othersBefore = order().map(r => r.name);
    const store = fakeStore();
    const io = fakeIo(store);
    const res = await applyTimezonePreset({ guild, userId: '100000000000000010', refuse: async () => null, channelId: '300000000000000001', store, panelIo: io, now: WINTER, botClient: {} });
    assert.equal(res.ok, true);
    assert.deepEqual(res.reused.map(r => r.name).sort(), ['Pacific Time (US/Canada)', 'india']);
    assert.equal(created.length, DEFAULT_ZONES.length - 2);
    for (const r of created) {
        assert.deepEqual(r.opts.colors, { primaryColor: ROLE_COLOR });
        assert.equal(r.opts.hoist, false);
        assert.equal(r.opts.mentionable, false);
        assert.deepEqual(r.opts.permissions, []);
    }
    // Under the bot (and the role that already sat right below it), first zone highest; every other
    // role keeps its order.
    const names = order().map(r => r.name);
    const botAt = names.indexOf(bot.name);
    assert.equal(names[botAt + 1], 'Pacific Time (US/Canada)', 'the role that held the slot under the bot');
    assert.deepEqual(names.slice(botAt + 2, botAt + 2 + created.length), created.map(r => r.name));
    const fresh = new Set(created.map(r => r.name));
    assert.deepEqual(names.filter(n => !fresh.has(n)), othersBefore.filter(n => !fresh.has(n)), 'others keep their order');
    assert.ok(created.every(r => r.position < bot.position));
    assert.equal(io.posts, 1);
    assert.ok(res.posted);
});

test('applying twice creates nothing new and posts no second message', async () => {
    const { guild, created } = fakeGuild();
    const store = fakeStore();
    const io = fakeIo(store);
    const first = await applyTimezonePreset({ guild, userId: '100000000000000010', refuse: async () => null, channelId: '300000000000000001', store, panelIo: io, now: WINTER, botClient: {} });
    const madeFirst = created.length;
    const second = await applyTimezonePreset({ guild, userId: '100000000000000010', refuse: async () => null, channelId: '300000000000000001', store, panelIo: io, now: SUMMER, botClient: {} });
    assert.equal(madeFirst, DEFAULT_ZONES.length);
    assert.equal(created.length, madeFirst, 'no new roles');
    assert.equal(second.created.length, 0);
    assert.equal(second.reused.length, DEFAULT_ZONES.length);
    assert.equal(io.posts, 1, 'one message');
    assert.equal(io.refreshes, 1, 'the second apply edits it');
    assert.equal(second.panelId, first.panelId);
    assert.equal(second.messageId, first.messageId);
    assert.equal(store.db.panels.size, 1);
    // Offsets were rewritten for the new date.
    const la = store.db.mappings.get(first.panelId).find(m => m.label === 'Pacific Time (US/Canada)');
    assert.match(la.description, /^UTC-07:00/);
});

test('a renamed role is still recognised by the id the preset recorded', async () => {
    const { guild, created } = fakeGuild();
    const store = fakeStore();
    const io = fakeIo(store);
    await applyTimezonePreset({ guild, userId: '100000000000000010', refuse: async () => null, channelId: '300000000000000001', store, panelIo: io, botClient: {} });
    created.find(r => r.name === 'India').name = 'IST crew';
    const n = created.length;
    await applyTimezonePreset({ guild, userId: '100000000000000010', refuse: async () => null, store, panelIo: io, botClient: {} });
    assert.equal(created.length, n);
});

test('placement moves: one role at a time, never at or above the bot; a placed list is left alone', () => {
    const { planRoleMove, rolesAlreadyPlaced } = tzr;
    const roles = [{ id: '1', position: 0 }, { id: '50', position: 43 }, { id: '51', position: 42 }, { id: '60', position: 1 }];
    assert.deepEqual(planRoleMove({ roles, botTopPosition: 43, roleId: '60' }), { role: '60', position: 42 });
    assert.equal(planRoleMove({ roles, botTopPosition: 43, roleId: '50' }), null, 'the bot itself');
    assert.equal(planRoleMove({ roles: [{ id: 'a', position: 1 }], botTopPosition: 1, roleId: 'a' }), null, 'no room');
    // Bot at 5, its second role at 4 (older), zone roles 70, 71 right under it.
    const placed = [{ id: '1', position: 0 }, { id: '50', position: 5 }, { id: '51', position: 4 }, { id: '70', position: 3 }, { id: '71', position: 2 }, { id: '60', position: 1 }];
    assert.ok(rolesAlreadyPlaced({ roles: placed, botTopPosition: 5, roleIds: ['70', '71'] }));
    assert.ok(!rolesAlreadyPlaced({ roles: placed, botTopPosition: 5, roleIds: ['71', '70'] }), 'wrong order');
    assert.ok(!rolesAlreadyPlaced({ roles: placed, botTopPosition: 5, roleIds: ['71'] }), 'not at the top');
});

test('re-sync puts every preset role back under the bot; a plain re-apply moves nothing', async () => {
    const { guild, created, bot, order, positionCalls } = fakeGuild({ existing: ['Gamer', 'Artist'] });
    const store = fakeStore();
    const io = fakeIo(store);
    await applyTimezonePreset({ guild, userId: '100000000000000010', refuse: async () => null, channelId: '300000000000000001', store, panelIo: io, botClient: {} });
    const calls = positionCalls.length;
    await applyTimezonePreset({ guild, userId: '100000000000000010', refuse: async () => null, store, panelIo: io, botClient: {}, placeAll: true });
    assert.equal(positionCalls.length, calls, 'already in place: no moves');
    // An admin drags India to the bottom; a plain apply leaves it, Re-sync brings it back.
    await guild.roles.setPositions([{ role: created.find(r => r.name === 'India').id, position: 1 }]);
    await applyTimezonePreset({ guild, userId: '100000000000000010', refuse: async () => null, store, panelIo: io, botClient: {} });
    assert.equal(order().at(-2).name, 'India');
    await applyTimezonePreset({ guild, userId: '100000000000000010', refuse: async () => null, store, panelIo: io, botClient: {}, placeAll: true });
    const names = order().map(r => r.name);
    const first = names.indexOf('Hawaii');
    assert.ok(first > names.indexOf(bot.name) && first <= names.indexOf(bot.name) + 2);
    assert.deepEqual(names.slice(first, first + created.length), created.map(r => r.name));
});

test('the dropdown: 24 zones + the remove option, one pick at a time, placeholder kept', async () => {
    const panel = { panel_name: 'Time zone', interaction_type: 'select_menu', panel_mode: 'unique', placeholder_text: PANEL_PLACEHOLDER, clear_option_label: CLEAR_LABEL };
    const mappings = DEFAULT_ZONES.map((z, i) => ({ role_id: String(5000 + i), label: z.label, description: describeZone(z.zone, WINTER) }));
    const { components } = await buildPanelMessage({ panel, mappings, guild: null });
    const menu = components[0].toJSON().components[0];
    assert.equal(menu.options.length, 25);
    assert.equal(menu.options.at(-1).value, CLEAR_VALUE);
    assert.equal(menu.options.at(-1).label, CLEAR_LABEL);
    assert.equal(menu.placeholder, 'Pick your time zone');
    assert.equal(menu.max_values, 1);
    assert.equal(panelCapacity(panel), 24);
    assert.equal(panelCapacity({ interaction_type: 'select_menu' }), 25);
});

test('unique mode: a new zone replaces the old role; the remove option takes it off', () => {
    const panelRoleIds = ['PT', 'ET', 'UK'];
    assert.deepEqual(planSelectToggle({ panelMode: 'unique', panelRoleIds, heldRoleIds: ['PT'], selected: ['UK'] }),
        { add: ['UK'], remove: ['PT'] });
    assert.deepEqual(planSelectToggle({ panelMode: 'unique', panelRoleIds, heldRoleIds: ['PT'], selected: [CLEAR_VALUE] }),
        { add: [], remove: ['PT'] });
    assert.deepEqual(planSelectToggle({ panelMode: 'unique', panelRoleIds, heldRoleIds: [], selected: [CLEAR_VALUE] }),
        { add: [], remove: [] });
});

// ── Sync with /timezone ──────────────────────────────────────────────────────

async function installed() {
    const { guild } = fakeGuild();
    const store = fakeStore();
    const res = await applyTimezonePreset({ guild, userId: '100000000000000010', refuse: async () => null, channelId: '300000000000000001', store, panelIo: fakeIo(store), botClient: {} });
    const roleOf = (label) => res.zones.find(z => z.label === label).role_id;
    return { guild, store, res, roleOf };
}

function fakeTz(initial = {}) {
    const users = new Map(Object.entries(initial));
    return {
        users,
        async getUserSettings(id) { return users.get(id) || null; },
        async setUserZone(id, zone) { users.set(id, { ...(users.get(id) || { private_mode: 0 }), time_zone: zone }); },
    };
}

test('picking a zone role saves that zone; an equivalent saved zone and the private flag are kept', async () => {
    const { guild, store, res, roleOf } = await installed();
    const tz = fakeTz({ u2: { time_zone: 'Europe/Paris', private_mode: 1 } });
    const line = await syncZoneFromPanelPick({ panelId: res.panelId, guildId: guild.id, userId: 'u1', addedRoleIds: [roleOf('UK / Ireland')], store, tz, now: WINTER });
    assert.equal(tz.users.get('u1').time_zone, 'Europe/London');
    assert.match(line, /Europe\/London/);
    const kept = await syncZoneFromPanelPick({ panelId: res.panelId, guildId: guild.id, userId: 'u2', addedRoleIds: [roleOf('Central Europe')], store, tz, now: WINTER });
    assert.equal(kept, null);
    assert.deepEqual(tz.users.get('u2'), { time_zone: 'Europe/Paris', private_mode: 1 });
    // Another panel: nothing happens.
    assert.equal(await syncZoneFromPanelPick({ panelId: 999, guildId: guild.id, userId: 'u3', addedRoleIds: ['x'], store, tz }), null);
    assert.equal(tz.users.has('u3'), false);
});

function fakeMember(held = []) {
    const roles = new Set(held);
    return {
        roles: {
            cache: { has: (id) => roles.has(id) },
            async add(id) { for (const r of [].concat(id)) roles.add(r); },
            async remove(ids) { for (const r of [].concat(ids)) roles.delete(r); },
        },
        held: roles,
    };
}

test('/timezone set gives the matching role and takes off the old one; private zones get no role', async () => {
    const { guild, store, roleOf } = await installed();
    const member = fakeMember([roleOf('Eastern Time (US/Canada)')]);
    const r = await syncRoleFromZone({ guild, member, zone: 'America/Vancouver', store, now: WINTER });
    assert.equal(r.status, 'ok');
    assert.deepEqual([...member.held], [roleOf('Pacific Time (US/Canada)')]);

    const priv = fakeMember([roleOf('India')]);
    assert.equal((await syncRoleFromZone({ guild, member: priv, zone: 'Asia/Tokyo', privateMode: true, store })).status, 'private');
    assert.deepEqual([...priv.held], [roleOf('India')], 'untouched');

    const none = fakeMember([roleOf('India')]);
    assert.equal((await syncRoleFromZone({ guild, member: none, zone: 'Asia/Tehran', store, now: WINTER })).status, 'no_match');
    assert.deepEqual([...none.held], []);

    const other = fakeGuild();
    assert.equal((await syncRoleFromZone({ guild: other.guild, member: fakeMember(), zone: 'Asia/Tokyo', store: fakeStore() })).status, 'not_installed');
});
