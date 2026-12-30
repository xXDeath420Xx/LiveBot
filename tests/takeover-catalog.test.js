/**
 * The takeover catalog: who we recognise, what we offer instead, and where it is set up.
 *
 * Every assertion here is about the audit telling the truth. A bot the catalog cannot name reads as a
 * bot we cannot replace; a replacement pointing at a command that does not exist, or a dashboard page
 * that is not there, sends an owner nowhere; and a poll read as a role panel rebuilds as dead buttons.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  FEATURES, BOT_CATALOG, KNOWN_BOTS, ALL_FEATURE_KEYS, candidatesFor, resolveBotMeta,
} from '../core/takeover-bots.js';
import { classifyTemplate } from '../core/takeover-classifier.js';
import { PAGES } from '../core/manage-nav.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { MOUNTS, slashPath } from '../core/command-mounts.js';
import { isPollText, isVoteOnly, storedPanelIsPoll, rolePanels } from '../core/takeover-profile.js';

const ROOT = new URL('..', import.meta.url).pathname;

test('every feature names a dashboard page that exists (or an explicit link)', () => {
  const pages = new Set([...PAGES.map(p => p.page), ...Object.keys(FEATURE_SPECS)]);
  for (const [key, f] of Object.entries(FEATURES)) {
    assert.ok('page' in f, `${key} has no page field`);
    if (f.page === null) assert.ok(f.href, `${key} has neither a page nor a link`);
    else assert.ok(pages.has(f.page), `${key} points at dashboard page "${f.page}", which does not exist`);
  }
});

/** Every `/command group sub` a replacement names, read straight out of the command sources. */
function commandSources() {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.js')) files.push(readFileSync(p, 'utf8'));
    }
  };
  walk(join(ROOT, 'commands'));
  return files;
}

test('every slash path a replacement names is a real command path', () => {
  const sources = commandSources();
  const named = (src, word) => new RegExp(`setName\\(\\s*['"\`]${word.replace(/[-]/g, '\\-')}['"\`]`).test(src);
  for (const [key, f] of Object.entries(FEATURES)) {
    for (const m of f.replacement.matchAll(/(?:^|[\s(,])\/([a-z][a-z0-9-]*(?: [a-z0-9-]+){0,2})/g)) {
      // `/manage logs-setup` is where the / menu lists the command logs-setup.
      const moved = Object.keys(MOUNTS).find(c => !MOUNTS[c].drop && `${m[1]} `.startsWith(`${slashPath(c)} `));
      const words = (moved ? m[1].replace(slashPath(moved), moved) : m[1]).split(' ').filter(w => /^[a-z0-9-]+$/.test(w));
      // Words after the path are prose ("/music (24/7 with …)"); only the leading command words count.
      const [top, ...after] = words;
      const stop = after.findIndex(w => ['and', 'or', 'with', 'the'].includes(w));
      const rest = stop < 0 ? after : after.slice(0, stop);
      // The same name is often an OPTION somewhere else (`emoji` on a dozen commands), so the path
      // passes when one source file names the command and every word under it.
      const files = sources.filter(src => named(src, top));
      assert.ok(files.length, `${key}: /${top} is not a command`);
      assert.ok(files.some(src => rest.every(w => named(src, w))),
        `${key}: "${m[0]}" is not a command path`);
    }
  }
});

test('every feature a catalog entry claims is one we offer', () => {
  for (const e of BOT_CATALOG) {
    for (const f of e.features) assert.ok(FEATURES[f], `${e.name} claims unknown feature ${f}`);
    if (e.coverage === 'partial') assert.ok(e.why, `${e.name} is partial but does not say what is lost`);
  }
});

test('catalog names and ids are unique', () => {
  const names = BOT_CATALOG.map(e => e.name.toLowerCase());
  assert.equal(new Set(names).size, names.length, 'duplicate catalog name');
  const ids = BOT_CATALOG.flatMap(e => e.ids);
  assert.equal(new Set(ids).size, ids.length, 'one application id on two entries');
  assert.equal(Object.keys(KNOWN_BOTS).length, ids.length);
});

test('bots an owner reported as "cannot replace" resolve, and we replace them', () => {
  for (const [id, name, feature] of [
    ['513423712582762502', 'TTS Bot', 'tts'],
    ['437618149505105920', 'EasyPoll', 'polls'],
    ['830530156048285716', 'Lofi Radio', 'music'],
  ]) {
    const m = resolveBotMeta(id, name);
    assert.ok(m, `${name} is not recognised`);
    assert.equal(m.coverage, 'full', `${name} should be fully replaceable`);
    assert.ok(m.features.includes(feature));
  }
  const restream = resolveBotMeta('489034866206310410', 'Restream');
  assert.equal(restream.coverage, 'full');   // /stream rebroadcasts the video itself
  assert.ok(restream.features.includes('multistream'));
  assert.ok(restream.features.includes('chat_relay'));
});

test('verdicts that used to be stale now match what exists', () => {
  assert.equal(resolveBotMeta('536991182035746816', 'Wick').coverage, 'full');      // CAPTCHA verification exists
  assert.equal(resolveBotMeta('416358583220043796', 'Xenon').coverage, 'full');     // full restore exists
  assert.ok(resolveBotMeta('716390085896962058', 'Pokétwo').features.includes('pokemon'));
});

test('webhook personas and repository webhooks resolve by name', () => {
  assert.equal(resolveBotMeta('wh:Stream Clips - Lumia (Twitch)', 'Stream Clips - Lumia (Twitch)')?.features[0], 'clips');
  assert.equal(resolveBotMeta('wh:PatchBot', 'PatchBot')?.features[0], 'game_news');
  assert.equal(resolveBotMeta('wh:GitHub', 'GitHub')?.coverage, 'none');
});

test('an unknown bot is classified against every feature, a known one only against its own', () => {
  assert.deepEqual([...candidatesFor(null)], [...ALL_FEATURE_KEYS]);
  assert.deepEqual([...candidatesFor(resolveBotMeta('513423712582762502', 'TTS Bot'))], ['tts']);
});

// Message shapes from real scans, with every name replaced by a placeholder (this repo is public).
const SHAPES = [
  ['embed:@someone|{user} has joined a voice channel.|Channel|Member Count', 'logging'],
  ['Reminder from somebody: feed the cat', 'reminders'],
  ['embed:**Question** Would you watch a drawing stream?', 'polls'],
  ['**somebody** asks: Pizza or pasta?', 'polls'],
  ['embed:{emoji} Successfully joined and bound to {channel}. {emoji}', 'music'],
  ['embed:{emoji} **•** Resumed the playback', 'music'],
  ['{emoji} All messages in this channel have been cleared.', 'auto_purge'],
  ['This channel will now receive notifications for **Some Game** Patches, beginning with the next one', 'game_news'],
  ['New video from **somechannel**! {url}', 'social_feeds'],
  ['ui:View on TikTok|View Analytics', 'tiktok'],
  ['someviewer just made a clip {url} (TWITCH)', 'clips'],
  ['`someone` was shouted out in a stream! They were last seen streaming: Some Game', 'shoutouts'],
  ['embed:This server requires you to verify yourself to get access to other channels', 'verification'],
  ['embed:Already Enabled|AI chatting is already enabled in this channel ({channel})!', 'ai_chat'],
  [':white_check_mark: The **setup** has been completed and will now **automatically update the counters', 'stat_channels'],
  ['embed:👊 Punch|**someone**, you\'re getting punched by **someone else**!', 'fun'],
  ['Welcome {user} to **Some Server**! You are the 36th member!', 'welcome'],
  ['embed:🎭 Roles Added|{user} received new roles|User|Roles Added', 'logging'],
  ['embed:🎨 Role Updated|Role **Some Role** was updated|Role|Changes', 'logging'],
  ['@everyone Someone is now live on Kick! Playing Some Game over at {url}', 'streams'],
];

test('real message shapes classify as the job they are, read against every feature', () => {
  for (const [text, want] of SHAPES) {
    const v = classifyTemplate(text, ALL_FEATURE_KEYS);
    assert.equal(v.feature, want, `"${text}" read as ${v.feature}`);
  }
});

test('polls are told apart from role panels', () => {
  const k = (n) => ({ emoji: { name: `${n}\u20E3` } });
  // Carl-bot's poll, and EasyPoll's.
  assert.equal(isPollText({}, '**someone** asks: Pizza or pasta?', '**someone** asks: Pizza or pasta?'), true);
  assert.equal(isPollText({}, '**Question**', '**Question** Would you watch?'), true);
  assert.equal(isPollText({ poll: {} }, 'Anything', ''), true);
  // A role panel that just happens to mention polls is not a poll.
  assert.equal(isPollText({}, 'Notification roles', 'React to get pinged for polls and events'), false);

  // Numbered reactions under a question, nothing resolved: a vote.
  assert.equal(isVoteOnly([k(1), k(2)], [{ roleId: null }, { roleId: null }], 'Which game next?', ''), true);
  // The same reactions on a panel whose options resolved to roles: a role panel, kept.
  assert.equal(isVoteOnly([k(1), k(2)], [{ roleId: '1' }, { roleId: null }], 'Pick a region?', ''), false);
  // A one-reaction rules gate is never a poll.
  assert.equal(isVoteOnly([{ emoji: { name: '✅' } }], [{ roleId: null }], 'Do you accept the rules?', ''), false);
});

test('stored profiles drop the polls they were derived with', () => {
  const poll = { name: '**someone** asks: Pizza or pasta?', kind: 'reactions', options: [{ emoji: '1⃣' }, { emoji: '2⃣' }] };
  const vote = { name: 'Which game next?', kind: 'reactions', options: [{ emoji: '1⃣' }, { emoji: '2⃣' }] };
  const panel = { name: 'Pronouns', kind: 'reactions', options: [{ emoji: '🧡', roleId: '1' }] };
  assert.equal(storedPanelIsPoll(poll), true);
  assert.equal(storedPanelIsPoll(vote), true);
  assert.equal(storedPanelIsPoll(panel), false);
  assert.deepEqual(rolePanels([poll, panel, vote]), [panel]);
});
