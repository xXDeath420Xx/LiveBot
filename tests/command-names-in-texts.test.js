import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

/*
 * Texts told people to use /games trade, /trivia start, /rpg start and /info nasa, commands that do not exist. Every
 * command named in these files is one of the real ones.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const NAMES = new Set();
for (const file of ['commands/fun/fun.js', 'commands/games/arcade.js', 'commands/games/rpg.js', 'commands/info/info.js', 'commands/economy/economy.js']) {
    const cmd = (await import(`../${file}`)).default;
    const j = cmd.data.toJSON();
    const walk = (node, path) => { NAMES.add(path); for (const o of node.options || []) if (o.type < 3) walk(o, `${path} ${o.name}`); };
    walk(j, j.name);
}
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

/** "/fun games trade", as written in <code>, in backticks, or after "Use" and "use". */
function named(src) {
    const out = [];
    for (const [, name] of src.matchAll(/(?:<code>|`|[Uu]se )\/([a-z]+(?: [a-z]+){0,2})(?=<\/code>|`| to |,|\.)/g)) out.push(name);
    return out;
}

test('the commands named in these texts exist', () => {
    let seen = 0;
    for (const file of ['dashboard/views/partials/manage/trading.ejs', 'core/trivia-manager.js', 'core/rpg-reply-handler.js', 'commands/info/info.js']) {
        for (const name of named(read(file))) {
            // "Use /rpg session start to begin": the words of the command end where a real name ends.
            const words = name.split(' ');
            assert.ok(words.some((_, i) => i > 0 && NAMES.has(words.slice(0, i + 1).join(' '))) || NAMES.has(name), `${file}: /${name}`);
            seen++;
        }
    }
    assert.ok(seen >= 8, `only ${seen} names found`);
    for (const good of ['fun games trade', 'arcade trivia start', 'rpg session start', 'economy trade offer']) assert.ok(NAMES.has(good), good);
});

test('the terms name the game that is there', () => {
    assert.doesNotMatch(read('dashboard/views/terms-tailwind.ejs'), /OwO integration/);
});
