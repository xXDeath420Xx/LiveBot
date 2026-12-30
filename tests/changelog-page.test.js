import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createViewEngine } from "../dashboard/services/view-engine.js";
import { buildChangelog, plainText, USER_NOTES, FIRST_RECORDED } from "../dashboard/services/changelog.js";

/*
 * /changelog is built from migration headers (dashboard/services/changelog.js). Recent migrations have
 * notes written for users; other headers lose references only the team can follow; a migration that is
 * not recorded as run (from 417 on) is left off.
 */
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const JARGON = /\bH-\d+|\bregister\b|\bcfx\b|[a-z]+_[a-z_]+|\.js\b|\bdocs\//i;

test("plainText drops register, owner and file references and keeps the rest", () => {
    assert.equal(plainText("suggestions wait for staff (register H-662)."), "suggestions wait for staff.");
    assert.equal(plainText("permanent tracking (owner request 2026-11-18: \"more than 7 days\")."), "permanent tracking.");
    assert.equal(plainText("daily digest (jobs/health-digest.js)."), "daily digest.");
    assert.equal(plainText("kept for 30 days (configurable)."), "kept for 30 days (configurable).");
});

test("every note reads as plain text for users, and belongs to a migration", async () => {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".js"));
    assert.ok(Object.keys(USER_NOTES).length >= 40);
    for (const [key, n] of Object.entries(USER_NOTES)) {
        assert.ok(n.title && n.desc, `note for ${key}`);
        assert.doesNotMatch(`${n.title} ${n.desc}`, JARGON, `note ${key}`);
        const mine = files.filter((f) => (/^\d+$/.test(key) ? f.startsWith(`${key}_`) : f === `${key}.js`));
        assert.equal(mine.length, 1, `${key}: ${mine.length} files; a number used twice needs the file name`);
    }
});

test("visitors see what is written for people; the technical list is for the owner", async () => {
    const entries = await buildChangelog(dir);
    const engine = createViewEngine({ viewsDir: path.join(dir, "../dashboard/views"), cache: false });
    const page = (locals) => engine.renderFile(path.join(dir, "../dashboard/views/changelog-tailwind.ejs"), { user: null, entries, updates: [], ...locals });
    const technical = entries.find((e) => !e.written), written = entries.filter((e) => e.written);
    const visitor = page({});
    assert.equal((visitor.match(/class="cl-entry/g) || []).length, written.length);
    assert.ok(visitor.includes("Server tune-up") && !visitor.includes(technical.title) && !visitor.includes("technical=1"));
    assert.ok(!/class="cl-id"/.test(visitor), "no numbers");
    assert.ok(page({ isOwner: true }).includes("/changelog?technical=1") && !page({ isOwner: true }).includes(technical.title), "the owner gets a link");
    const all = page({ isOwner: true, technical: true });
    assert.equal((all.match(/class="cl-entry/g) || []).length, entries.length);
    const ids = [...all.matchAll(/class="cl-entry[^"]*" id="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(ids).size, ids.length, "two migrations with one number have a link each");
});

test("a change carries the day it ran, not the day its file was copied", async () => {
    const recorded = new Map([["449_moderation_ticket_retention.js", new Date("2026-11-19T03:00:00Z")], ["565_tune_up.js", "2026-12-28 23:10:00"]]);
    const shown = await buildChangelog(dir, { recorded });
    assert.equal(shown.find((e) => e.id === 449).date, "2026-11-19");
    assert.deepEqual(shown.filter((e) => e.id >= FIRST_RECORDED).map((e) => e.id), [565, 449], "and only recorded ones are listed");
});

test("notes replace the header; unrecorded migrations from 417 on are left off", async () => {
    const all = await buildChangelog(dir);
    const e449 = all.find(e => e.id === 449);
    assert.equal(e449.title, USER_NOTES[449].title);
    assert.match(e449.date, /^\d{4}-\d{2}-\d{2}$/);
    const recorded = new Set(["449_moderation_ticket_retention.js"]);
    const shown = await buildChangelog(dir, { recorded });
    assert.ok(shown.some(e => e.id === 449));
    assert.ok(!shown.some(e => e.id >= FIRST_RECORDED && e.id !== 449), "only recorded ones from 417");
    assert.ok(shown.some(e => e.id === FIRST_RECORDED - 1), "older ones are all shown");
    for (const e of all) assert.doesNotMatch(e.desc, /\(register H-\d+/, `#${e.id}`);
});
