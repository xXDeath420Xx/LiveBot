/**
 * Replace other bots: three rules held over the source itself, so the same kinds of mistake cannot come back
 * unseen. None of this runs the code; it reads it.
 *
 *   1. An error that is swallowed says why. `.catch(() => null)` on a path whose answer is shown as a fact turned
 *      "could not ask" into "is not there". A catch that throws the error away (takes none, is empty, or takes it
 *      and never reads it) carries a `silent:` comment with its reason. Held over the takeover files, the files of
 *      the first setup and the scripts of the pages. The reader is tests/fixtures/swallowed-errors.js.
 *   2. The tables that say what replaces what stay in step: a feature the removal check can read has steps to
 *      read, the full run only switches on steps the check takes as proof, and a page named in a text exists.
 *   3. A text that says something is missing, blocked, skipped or cannot be done names where it is put right,
 *      or is listed below with the reason it needs no place.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from '../utils/db.js';
import { FEATURES, ALL_FEATURE_KEYS } from '../core/takeover-bots.js';
import { ENABLE_AFTER_REMOVAL, STEP_FEATURE, SET_UP_FEATURES, setUpWhere } from '../core/takeover-manager.js';
import { parityStepsFor, isAutoVerifiable } from '../core/bot-retirement.js';
import { PAGES } from '../core/manage-nav.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { swallowedErrors } from './fixtures/swallowed-errors.js';

after(async () => { await pool.end().catch(() => {}); });

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
/** The form page is not in the public copy (.publishignore keeps dashboard/private out): its checks are left out there. */
const FORM_PAGE = ['dashboard', 'private', 'takeover.html'].join('/');
const HAS_FORM_PAGE = fs.existsSync(path.join(root, FORM_PAGE));

const SOURCES = [
    'core/takeover-manager.js', 'core/bot-retirement.js', 'core/takeover-catalogue.js', 'core/takeover-questionnaire.js',
    'core/takeover-profile.js', 'core/takeover-bots.js', 'core/takeover-decisions.js', 'core/takeover-classifier.js',
    'core/takeover-owner.js', 'core/guild-analyzer.js', 'dashboard/routes/api/features/takeover.js', 'dashboard/routes/owner-answers.js',
];

// ── 1. swallowed errors ──

/**
 * The files of the first setup, which a new server meets before anything else: /setup, the basics, the checklist,
 * the guide posted on joining, and the event that runs for every server the bot is in.
 */
const FIRST_SETUP = [
    'core/setup-wizard.js', 'interactions/setup-wizard-handler.js', 'core/basics.js', 'core/setup-checklist.js', 'core/feature-setup.js',
    'core/orientation-manager.js', 'core/custom-bot-mapping.js', 'events/guildCreate.js', 'events/guildDelete.js', 'utils/link-key.js',
];
/** Pages: only what stands between their script tags is read. */
const PAGE_SCRIPTS = ['dashboard/views/partials/manage/takeover.ejs', 'dashboard/views/partials/manage/_setup-checklist.ejs', FORM_PAGE];
const scriptOf = (page) => [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');

test('the reader of swallowed errors sees each shape, and lets a reasoned one through', () => {
    const kinds = (src) => swallowedErrors(src).map((f) => f.kind).join(',');
    // What the rule saw before: no parameter, and the empty block.
    assert.equal(kinds('ask().catch(() => null);'), 'no-parameter');
    assert.equal(kinds('ask().catch(async () => { again(); });'), 'no-parameter', 'an async arrow was not seen before');
    assert.equal(kinds('try { ask(); } catch (e) {}'), 'empty-block');
    assert.equal(kinds('try { ask(); } catch {}'), 'empty-block');
    // New: it takes the error and does nothing with it.
    assert.equal(kinds('ask().catch((e) => null);'), 'unused');
    assert.equal(kinds('ask().catch(err => []);'), 'unused');
    assert.equal(kinds('ask().catch((err) => {\n  return { ok: false };\n});'), 'unused', 'over several lines');
    assert.equal(kinds('try { ask(); } catch (e) { return null; }'), 'unused');
    assert.equal(kinds('try { ask(); } catch (e) { /* e is not needed */ }'), 'unused', 'a comment that names it is not a use');
    assert.equal(kinds('try { ask(); } catch (error) { errors.push(1); }'), 'unused', 'a longer name that holds it is not a use');
    // An error that is used is not swallowed.
    assert.equal(kinds('ask().catch((e) => log(e.message));'), '');
    assert.equal(kinds('ask().catch(err => { log.warn(`no: ${err.message} }`); return null; });'), '', 'a bracket inside a text ends nothing');
    assert.equal(kinds('try { ask(); } catch (e) { if (/[)}]/.test(x)) throw e; }'), '', 'nor one inside a regular expression');
    assert.equal(kinds('try { ask(); } catch (e) { return { ok: false, error: e.message }; }'), '');
    // The reason, where the rule allows it.
    assert.equal(kinds('// silent: asked again a moment later\nask().catch(() => null);'), '');
    assert.equal(kinds('ask().catch((e) => null);   // silent: the caller reads null as unknown'), '');
    assert.equal(kinds('try { ask(); } catch (e) {\n  // silent: the look is cosmetic\n}'), '', 'inside the block');
    assert.equal(kinds('// silent: only this one\nask().catch(() => 1);\n\n\n\nask().catch(() => 2);'), 'no-parameter', 'a reason covers its own catch, not the next');
    assert.equal(swallowedErrors('a();\nb();\nask().catch(() => null);')[0].line, 3);
    assert.equal(kinds('// ask().catch(() => null) is what this was'), '', 'a catch in a comment is no catch');
});

test('a swallowed error says why', () => {
    for (const file of [...SOURCES, ...FIRST_SETUP, ...PAGE_SCRIPTS]) {
        if (!fs.existsSync(path.join(root, file))) {
            assert.equal(file, FORM_PAGE, `${file} is gone: take it out of the list, or put its new name in`);
            continue;   // the form page is not in the public copy
        }
        const text = read(file).replace(/\r\n/g, '\n');
        const open = swallowedErrors(PAGE_SCRIPTS.includes(file) ? scriptOf(text) : text);
        assert.deepEqual(open.map((f) => `${file}: ${f.kind}: ${f.text}`), [],
            `${file} throws an error away with no reason. Use the error, or write "// silent: <why a wrong answer cannot come of it>" on the catch or the line above.`);
    }
});

// ── 2. the tables stay in step ──

test('a feature the removal check can read has steps, and the full run switches on only steps the check reads', () => {
    const manager = read('core/takeover-manager.js');
    for (const feature of ALL_FEATURE_KEYS) {
        if (!isAutoVerifiable(feature)) continue;
        const keys = parityStepsFor(feature);
        assert.ok(keys.length > 0, `"${feature}" is checked by machine and has no step to check`);
        // Every step the check waits for is one the plan can make: named in the plan's source, or the step a
        // feature gets by rule (setup_<feature>).
        for (const key of keys) {
            const made = manager.includes(`'${key}'`) || (key.startsWith('setup_') && FEATURES[key.slice(6)]);
            assert.ok(made, `the removal check for "${feature}" waits for the step "${key}", and the plan never makes one`);
        }
    }
    for (const [feature, keys] of Object.entries(ENABLE_AFTER_REMOVAL)) {
        assert.ok(FEATURES[feature], `ENABLE_AFTER_REMOVAL names "${feature}", which is no feature`);
        const proof = parityStepsFor(feature);
        for (const key of keys) assert.ok(proof.includes(key), `the full run switches on "${key}" for "${feature}", and the removal check does not read that step: it would refuse after switching it on`);
        // And the other way: a step the check reads that the run never switches on leaves the bot in place for ever.
        for (const key of proof) assert.ok(keys.includes(key), `the removal check for "${feature}" reads "${key}", and the full run never switches it on`);
    }
    for (const feature of SET_UP_FEATURES) assert.ok(FEATURES[feature], `SET_UP names "${feature}", which is no feature`);
    for (const feature of Object.values(STEP_FEATURE)) assert.ok(FEATURES[feature], `STEP_FEATURE names "${feature}", which is no feature`);
});

test('a page named in a text is a page of the dashboard', () => {
    const pages = new Map(PAGES.map((p) => [p.page, p.title]));
    for (const [key, spec] of Object.entries(FEATURES)) {
        // A page of the menu, or one the menu draws from a feature's own settings (FEATURE_SPECS).
        if (spec.page) assert.ok(pages.has(spec.page) || FEATURE_SPECS[spec.page]?.label, `"${key}" sends people to the page "${spec.page}", which is not in the menu`);
        if (!spec.replacement) continue;
        const where = setUpWhere(spec);
        if (spec.page) assert.ok(where.includes(`"${pages.get(spec.page) ?? FEATURE_SPECS[spec.page].label}" page`), `${key}: ${where}`);
        assert.doesNotMatch(where, /on the dashboard/, key);
    }
});

// ── 3. a text that says no says where ──

const SAYS_NO = /needs|missing|not found|cannot|skipp|blocked/i;
/** A place a person can go: a quoted label, Discord's settings, a command, a channel, or a value that carries one. */
const NAMES_A_PLACE = /"[A-Z][^"]*"|Server Settings|(^|[\s(`])\/[a-z]|#|\$\{[^}]*(where|BOT_CARD|PLAN_SECTION|setUpWhere|whereToSetUp|link|page|command)/i;

/** Texts that say no and name no place, each with why that is right. Matched by file and by a piece of the text. */
const NO_PLACE_NEEDED = [
    ['core/takeover-manager.js', 'Re-upload ${s.missing.length} emoji', 'the step itself is the place: it is applied from the plan it is listed in'],
    ['core/takeover-manager.js', 'the platform role panel cannot use them', 'second half of the same sentence'],
    ['core/takeover-manager.js', 'we do not recognise this bot, so we cannot say what it does', 'a fact about an unknown bot; its card on the page is where it is read'],
    ['core/takeover-manager.js', 'anything it never reached is missing from', 'the sentence goes on to name the scan section'],
    ['core/takeover-manager.js', 'so every one needs its replacement', 'explains the order of the plan; nothing to do'],
    ['core/takeover-manager.js', 'is managed by Discord and cannot be granted by any bot', 'a fact about the role; there is no place where it changes'],
    ['core/takeover-manager.js', 'MISSING: ${missing.map', 'a console line of the command-line check, not shown on the page'],
    ['core/takeover-manager.js', 'upload the platform emoji first', 'names the emoji and the step that uploads them is the one above it in the plan'],
    ['core/takeover-manager.js', 'NOT posting: ${profile.skippedPanels', 'reports a choice made on the form'],
    ['core/takeover-manager.js', 'cannot be recovered by anyone', 'a fact: a bot keeps its command list to itself'],
    ['core/takeover-manager.js', 'SKIPPED (nothing enabled) — ${decision.why}', 'the reason carries the place (removalDecision)'],
    ['core/takeover-manager.js', 'SKIPPED — could not enable replacement', 'carries the error of the step that failed'],
    ['core/takeover-manager.js', 'removal SKIPPED — ${res.error}', 'the reason is the open checks, each with its own place'],
    ['core/takeover-manager.js', 'emoji not found, posted plain', 'reports what was done; the panel is posted and works'],
    ['core/takeover-manager.js', 'not kept (database needs migration 515)', 'for the person who runs the server software, not a setting'],
    ['core/bot-retirement.js', 'cannot be checked automatically, and ${later.length', 'the sentence ends with what to do, and the preview adds the card'],
    ['core/bot-retirement.js', '${quoted(unverifiable)} cannot be checked automatically', 'the sentence ends with what to do, and the preview adds the card'],
    ['core/bot-retirement.js', 'cannot compare: Discord has not told us our own roles yet', 'says what to do: open the bot again in a minute'],
    ['core/bot-retirement.js', 'cannot compare until Discord answers about this bot', 'the check above it says to open the bot again in a minute'],
    ['core/bot-retirement.js', 'cannot tell: Discord has not told us our own roles yet', 'says what to do: open the bot again in a minute'],
    ['core/bot-retirement.js', 'the 24h proof was skipped', 'reports a choice a person made'],
    ['core/bot-retirement.js', 'blocked: ${verdict.blockers', 'the blockers are the open checks, each with its own place'],
    ['core/takeover-questionnaire.js', 'thing we cannot do for you without a hand from you', 'a question on the form; the answer box is under it'],
    ['core/takeover-questionnaire.js', 'sec_alt skipped', 'a log line'],
    ['core/takeover-profile.js', 'channel(s) are hidden from the bot', 'part of a sentence that says what was not read'],
    ['core/takeover-profile.js', 'poll(s) left out, a poll grants no role', 'a fact; nothing to do'],
    ['core/takeover-profile.js', 'dropdown panel(s) were found and cannot be read', 'the sentence goes on to name the "Reaction roles" page'],
    ['core/takeover-bots.js', 'so balances cannot be carried across one-for-one', 'the sentence says what to do: export first'],
    ['dashboard/routes/api/features/takeover.js', 'the 24h parity proof is being skipped', 'a log line'],
    ['core/guild-analyzer.js', 'channel(s) unreadable, excluded from scan', 'a log line; the page lists the channels under "Scan the server"'],
];

/** String literals of a line of code, comments left out. */
function literals(line) {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return [];
    const code = line.replace(/\/\/.*$/, '');
    return [...code.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

test('a text that says something is missing, blocked or skipped names where it is put right', () => {
    const used = new Set();
    const open = [];
    for (const file of SOURCES) {
        read(file).split('\n').forEach((line, i) => {
            for (const text of literals(line)) {
                if (text.length < 25 || !text.includes(' ')) continue;   // a key, a column, a word
                if (!SAYS_NO.test(text) || NAMES_A_PLACE.test(text)) continue;
                const known = NO_PLACE_NEEDED.findIndex(([f, piece]) => f === file && text.includes(piece));
                if (known >= 0) { used.add(known); continue; }
                open.push(`${file}:${i + 1}  ${text.slice(0, 140)}`);
            }
        });
    }
    assert.deepEqual(open, [], 'these texts say no and name no place. Name the section, button, page or command, or add them to NO_PLACE_NEEDED with the reason');
    const stale = NO_PLACE_NEEDED.filter((_, i) => !used.has(i)).map(([f, piece]) => `${f}: ${piece}`);
    assert.deepEqual(stale, [], 'these entries of NO_PLACE_NEEDED match nothing any more: take them out');
});

test('the wordings that were wrong do not come back', () => {
    const FORBIDDEN = [
        [/the owner (said|approved|filled in|answered)/i, 'the form has no sign-in: say "on the form"'],
        [/ask and we will wire it up/i, 'names nothing a person can do'],
        [/on the dashboard(?! (under|page|menu))/i, 'name the page or the section'],
        [/no parity step produced/i, 'says nothing a person can act on'],
        [/sits at or above(?! our own)/i, 'say whose role is whose'],
    ];
    for (const file of [...SOURCES.filter((f) => f !== 'core/takeover-classifier.js' && f !== 'core/guild-analyzer.js'), 'dashboard/views/partials/manage/takeover.ejs', ...(HAS_FORM_PAGE ? [FORM_PAGE] : [])]) {
        read(file).split('\n').forEach((line, i) => {
            for (const text of literals(line)) {
                for (const [re, why] of FORBIDDEN) assert.doesNotMatch(text, re, `${file}:${i + 1}: ${why}`);
            }
        });
    }
});

test('the form page says nothing about one server, and nothing it cannot know', { skip: !HAS_FORM_PAGE && 'not in the public copy' }, () => {
    const page = read(FORM_PAGE);
    const text = page.slice(page.indexOf('<body'), page.indexOf('<script>'));
    assert.doesNotMatch(text, /\d{1,3},\d{3} messages|\b\d+ (bots|roles|colours)\b/i, 'a count written into the page is one server\'s count');
    assert.doesNotMatch(text, /your server has never|you were never|Fifteen bots/i);
    assert.doesNotMatch(text, /<table/i, 'the table of one server\'s bots is gone: what is asked comes from /answers');
    assert.match(page, /r\.status === 404/, 'only a 404 is "this link is no longer valid"');
    assert.match(page, /value === 'yes'/, '"picked" counts a yes, not any answer');
});
