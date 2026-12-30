/*
 * /tools translate text and detect use the bot's own translator and show the whole answer; /movie config keeps the control
 * role when none is given; every file in commands/ is a command or named as a helper. Fakes only, no network.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);   // some modules want one to load; nothing is encrypted here
const pool = (await import('../utils/db.js')).default;
const { handleTranslateText, handleTranslateDetect } = await import('../commands/tools/tools-translate-handler.js');
const { default: tools } = await import('../commands/tools/tools.js');
const { default: movie } = await import('../commands/media/movie.js');

async function run(handler, options, deps) {
    const replies = [];
    await handler({ guildId: 'g', options: { getString: (k) => options[k] ?? null }, deferReply: async () => {}, editReply: async (m) => { replies.push(m); } }, deps);
    assert.equal(replies.length, 1);
    return replies[0];
}
const translator = (answer) => { const asked = []; return { asked, translate: async (text, opts) => { asked.push([text, opts]); return typeof answer === 'function' ? answer(text, opts) : answer; } }; };

test('translate: goes through the shared translator, for a person who asked', async () => {
    const t = translator({ text: 'Guten Morgen', from: 'en', to: 'de', engine: 'libre' });
    const r = await run(handleTranslateText, { text: 'Good morning', to: 'Deutsch' }, t);
    assert.deepEqual(t.asked, [['Good morning', { to: 'de', from: 'auto', guildId: 'g', priority: 'user' }]]);
    const embed = r.embeds[0].data;
    assert.match(embed.title, /^Translated to German/);
    assert.equal(embed.description, 'Guten Morgen');
    assert.match(embed.fields[0].name, /^From English/);
    assert.match(embed.footer.text, /LibreTranslate/, 'says who really translated it');
    assert.deepEqual(r.allowedMentions, { parse: [] });
});

test('translate: any of the 50 languages, by name or code, and the codes the old choices had', async () => {
    for (const [typed, code] of [['Ukrainian', 'uk'], ['pt-BR', 'pb'], ['no', 'nb'], ['zh', 'zh'], ['id', 'id'], ['EN', 'en'], [undefined, 'en']]) {
        const t = translator({ text: 'x', from: 'fi', to: code });
        await run(handleTranslateText, { text: 'moi', to: typed }, t);
        assert.equal(t.asked[0][1].to, code, String(typed));
    }
    const t = translator(null);
    assert.match((await run(handleTranslateText, { text: 'moi', to: 'Klingon' }, t)).content, /don't know that language/);
    assert.equal(t.asked.length, 0);
});

test('translate: a long answer is shown as far as it fits, and is whole in the file', async () => {
    const long = 'word '.repeat(1500);
    const r = await run(handleTranslateText, { text: 'x'.repeat(4900), to: 'de' }, translator({ text: long, from: 'en', to: 'de', engine: 'google' }));
    assert.equal(r.embeds[0].data.description.length, 4000);
    assert.equal(r.files[0].attachment.toString('utf8'), long);
    const middle = 'word '.repeat(700);
    const m = await run(handleTranslateText, { text: 'x', to: 'de' }, translator({ text: middle, from: 'en', to: 'de', engine: 'google' }));
    assert.equal(m.embeds[0].data.description, middle, 'more than the 1,000 characters it used to stop at');
    assert.deepEqual(m.files, []);
});

test('translate: both engines are down, or the text is in that language already', async () => {
    assert.match((await run(handleTranslateText, { text: 'hi', to: 'de' }, translator(null))).content, /Couldn't translate that right now/);
    assert.match((await run(handleTranslateText, { text: 'Olá', to: 'pt' }, translator({ text: 'Olá', from: 'pb', to: 'pt' }))).content, /already Portuguese/);
});

test('detect: says the language, and how sure it is when it is not', async () => {
    const detect = (found) => run(handleTranslateDetect, { text: 'Ich bin in Berlin' }, { detect: async () => found });
    assert.match((await detect({ lang: 'de', confidence: 0.92, candidates: [{ lang: 'de', confidence: 0.92 }] })).embeds[0].data.title, /^German/);
    const unsure = (await detect({ lang: 'de', confidence: 0.55, candidates: [{ lang: 'de', confidence: 0.55 }, { lang: 'nl', confidence: 0.3 }, { lang: 'en', confidence: 0.01 }] })).embeds[0].data;
    assert.match(unsure.title, /^Probably German/);
    assert.match(unsure.footer.text, /^55 percent sure\. It could also be Dutch 🇳🇱\. /);
    assert.match((await detect(null)).content, /Couldn't tell which language/);
});

test('the opt-out says what it does not do', () => {
    const group = tools.data.toJSON().options.find((o) => o.name === 'translate');
    const optOut = group.options.find((o) => o.name === 'opt-out').description;
    assert.match(optOut, /\/voice privacy opt-out/);
    assert.doesNotMatch(optOut, /or read aloud/);
});

test('/movie config without a role leaves the control role alone', async () => {
    const sql = [];
    pool.execute = async (q, p) => { sql.push([q.replace(/\s+/g, ' '), p]); return [[]]; };
    const config = async (role) => {
        sql.length = 0;
        await movie.execute({
            guildId: 'g', user: { id: 'u' }, member: { permissions: { has: () => true } }, reply: async () => {},
            options: { getSubcommandGroup: () => null, getSubcommand: () => 'config', getBoolean: () => true, getRole: () => role },
        });
        return sql.find(([q]) => /^INSERT INTO `cinema_config`/.test(q));
    };
    const [q, p] = await config(null);
    assert.ok(!/control_role_id/.test(q));
    assert.deepEqual(p, ['g', 1]);
    assert.deepEqual((await config({ id: '400000000000000001' }))[1], ['g', 1, '400000000000000001']);
});

test('every file in commands/ is a command, or is named as a helper of one (no false warning at each start)', async () => {
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'commands');
    const wrong = [];
    for (const folder of fs.readdirSync(root).filter((f) => fs.statSync(path.join(root, f)).isDirectory())) {
        for (const file of fs.readdirSync(path.join(root, folder)).filter((f) => f.endsWith('.js') && !/-handlers?\.js$/.test(f))) {
            const { default: command } = await import(pathToFileURL(path.join(root, folder, file)));
            if (!command?.data || !command?.execute) wrong.push(`${folder}/${file}`);
        }
    }
    assert.deepEqual(wrong, []);
});
