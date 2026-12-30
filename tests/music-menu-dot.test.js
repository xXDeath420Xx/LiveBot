/*
 * The Music dot in the server dashboard's menu: On only where music commands work (music_config.enabled = 1,
 * utils/music_helpers.js). It said On for servers that never switched music on, and Off for some where it plays. No database.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManageNav } from '../core/manage-nav.js';
import { FEATURE_SPECS, FEATURE_KEYS } from '../core/feature-config-spec.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';

const views = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'dashboard/views');
const engine = createViewEngine({ viewsDir: views, cache: false });
const render = (template, page, extra) => engine.renderFile(path.join(views, `${template}.ejs`), {
    user: { id: '1', username: 'tester', avatar: null, isSuperAdmin: false, canCreateBots: false },
    guild: { id: '222222222222222222', name: 'Test', icon: null, memberCount: 10 }, page,
    manageNav: buildManageNav(FEATURE_SPECS), featureConfigKeys: FEATURE_KEYS, featureConfigSpecs: FEATURE_SPECS,
    roles: [], channels: [], voiceChannels: [], categories: [], csrfToken: 't', userPrefs: { pinnedPages: [] },
    prefixConfig: {}, antiRaidConfig: {}, antiNukeConfig: {}, quarantineConfig: {}, ...extra,
});

// What the route passes: the music_config row (none for a server that never saved Music) with ai_dj_enabled always added,
// and the page's state from core/page-status.js.
const CASES = [
    ['never set up', { ai_dj_enabled: 0 }, 'none', null],
    ['switched off', { enabled: 0, is_enabled: 0, ai_dj_enabled: 0 }, 'off', 'off'],
    ['on, with the old column still 0', { enabled: 1, is_enabled: 0, ai_dj_enabled: 0 }, 'on', 'on'],
    ['on', { enabled: 1, is_enabled: 1, ai_dj_enabled: 1 }, 'on', 'on'],
];

test('the menu shows the state the commands obey', () => {
    for (const [name, musicConfig, state, dot] of CASES) {
        const html = render('manage-tailwind', 'leveling', { musicConfig, pageStatus: { music: state } });
        const link = html.match(/<li><a href="\/manage\/222222222222222222\?page=music"[^>]*>[\s\S]*?<\/a><\/li>/);
        assert.ok(link, `${name}: the Music link`);
        const shown = link[0].match(/cf-nav-dot is-(on|off)/);
        assert.equal(shown ? shown[1] : null, dot, name);
    }
});
