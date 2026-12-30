// H-873: auto hunts with no hunt channels set used to be skipped silently, forever.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { autoHuntChannels } from '../core/emoji-hunt-logic.js';

test('hunt channels win when set', () => {
    assert.deepEqual(autoHuntChannels({ hunt_channels: ['1', '2'], announce_channel_id: '9' }), ['1', '2']);
});

test('no hunt channels: the announce channel, as a manual /start uses its own channel', () => {
    assert.deepEqual(autoHuntChannels({ hunt_channels: [], announce_channel_id: '1582077974725787688' }), ['1582077974725787688']);
});

test('neither set: nothing', () => {
    assert.deepEqual(autoHuntChannels({ hunt_channels: [], announce_channel_id: null }), []);
    assert.deepEqual(autoHuntChannels({}), []);
});

test('the auto-hunt loop uses autoHuntChannels and passes them to startHunt', () => {
    const src = readFileSync(new URL('../core/emoji-hunt-manager.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /if \(!settings\.hunt_channels\.length\) continue;/);
    assert.match(src, /const channelIds = L\.autoHuntChannels\(settings\);/);
    assert.match(src, /startHunt\(\{ guild, client: c, trigger: 'auto', channelIds \}\)/);
});

test('the page and the command ask for a hunt channel or an announcement channel, not for a hunt channel only (GAME-68)', async () => {
    const { FEATURE_SPECS } = await import('../core/feature-config-spec.js');
    assert.match(FEATURE_SPECS.emojihunt.note, /Automatic hunts need a hunt channel or an announcement channel\./);

    const pool = (await import('../utils/db.js')).default;
    const { handleConfig } = await import('../commands/games/arcade-emojihunt-handler.js');
    const real = pool.execute;
    let stored = {};
    pool.execute = async (sql, params) => {
        if (/^\s*(INSERT|UPDATE)/i.test(sql)) { const json = params.find((p) => typeof p === 'string' && p.startsWith('{')); if (json) stored = JSON.parse(json); return [{ affectedRows: 1 }]; }
        return [Object.keys(stored).length ? [{ config: JSON.stringify(stored), settings: JSON.stringify(stored), enabled: 1 }] : []];
    };
    const config = async (options) => {
        let reply;
        const get = (k) => options[k] ?? null;
        await handleConfig({ guildId: '100000000000000001', guild: { id: '100000000000000001', channels: { cache: new Map([['9', { id: '9', isTextBased: () => true }]]) } }, user: { id: '1' }, member: { permissions: { has: () => true } },
            options: { getString: get, getBoolean: get, getChannel: get, getRole: get, getInteger: get }, deferReply: async () => {}, editReply: async (p) => { reply = p; } });
        return reply.content || '';
    };
    try {
        assert.match(await config({ auto: true }), /hunt channel or an announcement channel/);
        assert.equal(await config({ auto: true, 'announce-channel': { id: '9' } }), '', 'an announcement channel is enough');
    } finally { pool.execute = real; }
});
