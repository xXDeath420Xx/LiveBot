import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    cahErrorText, KNOWN_ERROR_CODES, czarModeLabel, timeoutPolicyLabel, visibilityLabel,
    stateLabel, endReasonLabel, phaseLabel, humanize,
} from '../core/cah-text.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('every error code CAH code can return has its own player text', () => {
    const files = [
        'core/cah-manager.js', 'core/cah-actions.js', 'core/cah-deck-importer.js',
        'dashboard/routes/cah.js', 'dashboard/socket/handlers/cah.js',
    ];
    const codes = new Set();
    for (const f of files) {
        const src = read(f);
        for (const m of src.matchAll(/ok: false, reason:\s*'([a-z0-9_]+)'/g)) codes.add(m[1]);
        for (const m of src.matchAll(/(?:failJson\(res, \d+|emitError\(socket), '([a-z0-9_]+)'/g)) codes.add(m[1]);
    }
    assert.ok(codes.size > 30, `found ${codes.size} codes`);
    const missing = [...codes].filter(c => !KNOWN_ERROR_CODES.includes(c));
    assert.deepEqual(missing, [], `codes without player text: ${missing.join(', ')}`);
});

test('nsfw_deck_requires_opt_in names the pack and says exactly what to turn on, and where', () => {
    const t = cahErrorText('nsfw_deck_requires_opt_in', { nsfwDeckNames: ['🔥 CertiFried Mega Pack'], guildId: '1535014964883099738' });
    assert.match(t, /🔥 CertiFried Mega Pack is marked NSFW/);
    assert.match(t, /\/cah start nsfw:True/);
    assert.match(t, /\/cah config set nsfw_allowed:True/);
    assert.match(t, /https:\/\/certifriedmultitool\.com\/manage\/1535014964883099738\/cah-config/);
    assert.match(t, /certifriedmultitool\.com\/cah/);
    assert.doesNotMatch(t, /nsfw_deck_requires_opt_in|`nsfw`/);
    assert.ok(t.length < 1900, 'fits a Discord message');
});

test('nsfw text for several packs and for the website', () => {
    assert.match(cahErrorText('nsfw_deck_requires_opt_in', { nsfwDeckNames: ['A', 'B'] }), /^A and B are marked NSFW/);
    const web = cahErrorText('nsfw_deck_requires_opt_in', { nsfwDeckNames: ['A'] }, { web: true });
    assert.match(web, /Allow NSFW packs/);
    assert.doesNotMatch(web, /\/cah start/);
    const many = cahErrorText('nsfw_deck_requires_opt_in', { nsfwDeckNames: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] });
    assert.match(many, /and 2 more/);
});

test('context fields shape the text', () => {
    assert.match(cahErrorText('need_3_players', { neededMore: 2 }), /2 more players/);
    assert.match(cahErrorText('need_3_players', { neededMore: 1 }), /1 more player to/);
    assert.match(cahErrorText('too_many_blanks', { maxBlankCards: 5 }), /at most 5 blank cards/);
    assert.match(cahErrorText('rate_limited', { retryAfter: 30 }), /30 seconds/);
});

test('an unknown code never shows the code itself', () => {
    const t = cahErrorText('some_internal_code_x');
    assert.doesNotMatch(t, /some_internal_code_x/);
    assert.match(t, /Something went wrong/);
    assert.equal(typeof cahErrorText(undefined), 'string');
});

test('czar modes: every value the /cah command and the website offer has a label', () => {
    for (const src of [read('commands/fun/cah.js'), read('dashboard/views/cah-lobby.ejs')]) {
        const block = src.match(/czar_rotation[\s\S]*?\)\)|name="czarRotation"[\s\S]*?<\/select>/)[0];
        const values = [...block.matchAll(/value[:=]\s*['"]([a-z_]+)['"]/g)].map(m => m[1]);
        assert.ok(values.length >= 3, `values ${values}`);
        for (const v of values) assert.doesNotMatch(czarModeLabel(v), /_/, v);
    }
    assert.equal(czarModeLabel('previous_winner'), 'Previous winner');
    assert.equal(czarModeLabel('rotate'), 'Takes turns');
    assert.equal(czarModeLabel('random'), 'Random');
});

test('other enums shown in CAH embeds have labels', () => {
    assert.equal(visibilityLabel('guild_only'), 'This server');
    assert.equal(timeoutPolicyLabel('auto_random'), 'play a random card for them');
    assert.equal(stateLabel('SUBMITTING'), 'Players are picking cards');
    assert.equal(endReasonLabel('points_reached'), 'A player reached the winning score');
    assert.equal(endReasonLabel('ended_by_host'), 'Ended by the host');
    assert.equal(phaseLabel('judging'), 'while judging');
    // every reason the engine and the cleanup job end a game with has its own label
    const ends = new Set();
    for (const f of ['core/cah-manager.js', 'jobs/cah-cleanup.js', 'commands/fun/cah.js', 'dashboard/socket/handlers/cah.js']) {
        for (const m of read(f).matchAll(/(?:endGame\(|adminForceEndGame\([^,]+, )'([a-z_]+)'/g)) ends.add(m[1]);
    }
    for (const m of read('core/cah-manager.js').matchAll(/gameOver: true, reason: '([a-z_]+)'/g)) ends.add(m[1]);
    assert.ok(ends.size >= 5, [...ends].join());
    for (const r of ends) assert.notEqual(endReasonLabel(r), humanize(r), `no label for end reason ${r}`);
});

test('humanize: the fallback reads as words', () => {
    assert.equal(humanize('some_new_mode'), 'Some new mode');
    assert.equal(humanize(''), '');
});
