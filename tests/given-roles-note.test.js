// The line next to a list of roles the bot gives (public/js/cf-given-roles.js): what saving would answer, that a role somebody with more
// rights chose may stay, and what a role with staff permissions brings with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { teachSelects } from './fixtures/page-dom.js';

const [PLAIN, BANS, BOSS] = ['500000000000000011', '500000000000000012', '500000000000000013'];
const POWER = '"Bans" comes with Ban Members.', NO = 'permissions you do not have yourself', NEVER = 'does not give out a role like that';
const script = fs.readFileSync('dashboard/public/js/cf-given-roles.js', 'utf8');

/** A page with one list of these three roles, `set` chosen; `answer` is what the server says about them (null: it does not answer). */
async function page({ gives = 'some', set = [], answer, filled = true, multiple = false }) {
    const options = [['', 'None'], [PLAIN, '@Regular'], [BANS, '@Bans'], [BOSS, '@Boss']].map(([id, name]) => `<option value="${id}"${set.includes(id) ? ' selected' : ''}>${name}</option>`).join('');
    const { window, document } = parseHTML(`<html><body><div><select data-gives="${gives}"${multiple ? ' multiple' : ''}>${filled ? options : ''}</select></div></body></html>`);
    teachSelects(document);
    const asked = [];
    vm.runInNewContext(script, {
        window, document, location: { pathname: '/manage/200000000000000001' },
        fetch: async (url) => { asked.push(url); if (!answer) throw new Error('offline'); return { ok: true, json: async () => answer }; },
    });
    const select = document.querySelector('select');
    const settle = () => new Promise((r) => { setTimeout(r, 5); });
    const fire = (what) => select.dispatchEvent(new window.Event(what, { bubbles: true }));
    await settle();
    return {
        asked, select, fill: () => { select.innerHTML = options; },
        note: () => { const n = document.querySelector('.cf-given-note'); return n && !n.hidden ? n.textContent : ''; },
        async choose(...ids) { fire('focusin'); for (const o of select.querySelectorAll('option')) o.selected = ids.includes(o.getAttribute('value')); fire('change'); await settle(); },
        async change() { fire('change'); await settle(); },
    };
}
const forMod = { mine: null, roles: { [BANS]: { no: NO, never: null, power: POWER }, [BOSS]: { no: NO, never: NEVER, power: 'Administrator' } } };
const forOwner = { mine: null, roles: { [BANS]: { no: null, never: null, power: POWER }, [BOSS]: { no: null, never: NEVER, power: 'Administrator' } } };
const forHelper = { mine: 'You need the Manage Roles permission', roles: {} };

test('a role this person could not give: the sentence saving would answer with, and nothing for an ordinary one', async () => {
    const p = await page({ answer: forMod });
    assert.deepEqual([p.note(), p.asked], ['', []], 'nothing chosen, nothing asked');
    await p.choose(BANS);
    assert.equal(p.note(), NO);
    await p.choose(PLAIN);
    assert.equal(p.note(), '');
    await p.choose('');
    assert.equal(p.note(), '');
    assert.deepEqual(p.asked, ['/api/guilds/200000000000000001/given-roles'], 'asked once');
    const h = await page({ answer: forHelper });
    await h.choose(PLAIN);
    assert.equal(h.note(), forHelper.mine);
});

test('what somebody with more rights chose is said to stay, with what it brings', async () => {
    const p = await page({ answer: forMod, set: [BANS] });
    assert.equal(p.note(), `"Bans" was chosen by somebody with more rights. You can keep it or take it out. ${POWER}`);
    await p.choose(PLAIN);
    assert.equal(p.note(), '');
    await p.choose(BANS);
    assert.match(p.note(), /You can keep it/, 'back to what it was');
    const several = await page({ answer: forHelper, set: [PLAIN, BANS], multiple: true });
    assert.equal(several.note().match(/was chosen by somebody with more rights/g).length, 2);
});

test('the owner is told what a role with staff permissions brings, and that a role everybody gets cannot be one with Administrator', async () => {
    const some = await page({ answer: forOwner });
    await some.choose(BOSS);
    assert.equal(some.note(), 'Administrator');
    const everybody = await page({ answer: forOwner, gives: 'everybody' });
    await everybody.choose(BOSS);
    assert.equal(everybody.note(), NEVER);
    await everybody.choose(BANS);
    assert.equal(everybody.note(), POWER);
});

test('a list that a script fills later knows what was set; without an answer the page stays as it is', async () => {
    const p = await page({ answer: forMod, set: [BANS], filled: false });
    p.fill();
    await p.change();
    assert.match(p.note(), /You can keep it/);
    await p.choose(BOSS);
    assert.equal(p.note(), NO);
    const offline = await page({ answer: null, set: [BANS] });
    await offline.choose(BOSS);
    assert.equal(offline.note(), '');
});

test('every list of a role the bot gives has the mark', () => {
    const NAMES = 'roles_to_assign|bot_roles|live_role_id|presence_live_role_id|liveRoleId|muted_role_id|quarantine_role_id|spammerRoleId|vip_role_id|mod_role_id|birthday_role_id|boost_role_id';
    const views = 'dashboard/views';
    const bare = [];
    let seen = 0;
    for (const file of fs.readdirSync(views, { recursive: true }).filter((f) => f.endsWith('.ejs'))) {
        for (const [tag] of fs.readFileSync(path.join(views, file), 'utf8').matchAll(new RegExp(`<select[^>]*name="(?:${NAMES})"[^>]*>`, 'g'))) {
            seen++;
            if (!/data-gives="(some|everybody)"/.test(tag)) bare.push(`${file}: ${tag}`);
        }
    }
    assert.deepEqual(bare, []);
    assert.ok(seen >= 14, `lists found: ${seen}`);
    assert.match(fs.readFileSync(`${views}/manage-tailwind.ejs`, 'utf8'), /<script src="\/js\/cf-given-roles\.js" defer>/);
});
